import { and, asc, eq, inArray, lt, lte, sql, type SQL } from "drizzle-orm";
import { assets, evidenceMirrorCopies, heartbeatRuns, issueAttachments, runnerApiResponseReservations, storedObjectDeletions, type Db } from "@paperclipai/db";
import { isRunLogStoreType, type RunLogStore } from "../../run-log-store.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "../../delivery-work-notifications.js";
import type { StorageService } from "../../../storage/types.js";
import { getEvidenceBucket, type EvidenceBucket, type EvidenceDestination } from "../../evidence-bucket.js";
import { logActivity } from "../../activity-log.js";
import { logger } from "../../../middleware/logger.js";

const OBJECT_BATCH_SIZE = 50;
const OBJECT_RETRY_MS = 30_000;
// After this many failed attempts a bucket copy that will not go away is
// reported to the company activity log, where the board sees it.
const EVIDENCE_MIRROR_ALERT_ATTEMPTS = 5;

const UPLOAD_GRACE_MS = 10 * 60_000;
const UNSETTLED_RECHECK_MAX_MS = 24 * 60 * 60_000;

function destinationColumn(bucket: Pick<EvidenceBucket, "deletionTarget">): { skip: boolean; logStore: string | null } {
  const target = bucket.deletionTarget();
  if (target.kind === "none") return { skip: true, logStore: null };
  // Stored in log_store (unused by evidence rows): the destination, never credentials.
  return { skip: false, logStore: target.kind === "known" ? JSON.stringify(target.destination) : null };
}

function parseDestination(raw: unknown): EvidenceDestination | null {
  try {
    const value = (typeof raw === "string" ? JSON.parse(raw) : raw) as Partial<EvidenceDestination> | null;
    return value && typeof value.endpoint === "string" && typeof value.bucket === "string" && typeof value.prefix === "string"
      ? { endpoint: value.endpoint, bucket: value.bucket, prefix: value.prefix }
      : null;
  } catch {
    return null;
  }
}

/**
 * Record a copy and its destination before it is uploaded, under a lock on the attachment's
 * asset row. Every removal path takes the same lock before it reads the records, so either the
 * removal sees this record, or this sees the attachment already gone. Returns false (record
 * nothing, upload nothing) when the attachment no longer exists. Throws if it cannot be recorded.
 */
export async function registerEvidenceMirrorCopy(db: Pick<Db, "transaction">, companyId: string, objectKey: string, destination: EvidenceDestination): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [asset] = await tx.select({ id: assets.id }).from(assets)
      .where(and(eq(assets.companyId, companyId), eq(assets.objectKey, objectKey))).for("update");
    if (!asset) return false;
    await tx.insert(evidenceMirrorCopies).values({ companyId, objectKey, destination })
      .onConflictDoUpdate({
        target: [evidenceMirrorCopies.companyId, evidenceMirrorCopies.objectKey],
        set: { destination, state: "uploading", settledAt: null, putOutcome: null, updatedAt: new Date() },
      });
    return true;
  });
}

/**
 * Record how an upload ended, whatever state the record is in. A live record becomes "present".
 * If a removal is already waiting (state "deleting"), its queue row becomes due: now when the
 * upload landed, after a full grace period when it failed. The record is locked before the queue
 * row, the same order the worker uses. Returns false when the record no longer exists.
 */
export async function settleEvidenceMirrorCopy(db: Pick<Db, "transaction">, companyId: string, objectKey: string, outcome: "landed" | "failed", graceMs: number = UPLOAD_GRACE_MS): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [record] = await tx.select().from(evidenceMirrorCopies)
      .where(and(eq(evidenceMirrorCopies.companyId, companyId), eq(evidenceMirrorCopies.objectKey, objectKey)))
      .for("update").limit(1);
    if (!record) return false;
    const now = new Date();
    await tx.update(evidenceMirrorCopies).set({
      settledAt: now,
      putOutcome: outcome,
      state: record.state === "uploading" ? "present" : record.state,
      updatedAt: now,
    }).where(eq(evidenceMirrorCopies.id, record.id));
    if (record.state === "deleting") {
      await notifyDeliveryWork(tx as unknown as Db, DELIVERY_QUEUES.toolConnectionContentDeletion);
      await tx.update(storedObjectDeletions)
        .set({ notBefore: outcome === "landed" ? now : new Date(now.getTime() + graceMs) })
        .where(and(eq(storedObjectDeletions.companyId, companyId), eq(storedObjectDeletions.kind, "evidence_mirror"), eq(storedObjectDeletions.objectKey, objectKey)));
    }
    return true;
  });
}

/** Wait before rechecking a record whose upload never reported: its age, at least the grace, at most a day. */
export function unsettledRecheckDelayMs(ageMs: number, graceMs: number): number {
  return Math.min(Math.max(ageMs, graceMs), UNSETTLED_RECHECK_MAX_MS);
}

/** Lock these companies' asset rows in id order, so every removal path serializes with registration. */
async function lockAssetKeys(tx: Pick<Db, "select">, where: SQL | undefined): Promise<string[]> {
  const rows = await tx.select({ key: assets.objectKey }).from(assets).where(where).orderBy(asc(assets.id)).for("update");
  return rows.map((r) => r.key);
}

/**
 * Queue removal of the evidence-bucket copies of these attachments (all versions), at the
 * destination recorded when each was uploaded. Attachments mirrored before records existed
 * fall back to the current config; nothing is queued only when no bucket was ever configured.
 * Callers hold the asset row lock (or have deleted the row) before calling. Returns how many
 * deletions were queued.
 */
export async function queueEvidenceMirrorDeletion(
  tx: Pick<Db, "insert" | "select" | "update">,
  companyId: string,
  objectKeys: string[],
  options: { bucket?: Pick<EvidenceBucket, "deletionTarget"> } = {},
): Promise<number> {
  if (objectKeys.length === 0) return 0;
  const records = await tx.select().from(evidenceMirrorCopies)
    .where(and(eq(evidenceMirrorCopies.companyId, companyId), inArray(evidenceMirrorCopies.objectKey, objectKeys)));
  const recorded = new Map(records.map((r) => [r.objectKey, r.destination]));
  const fallback = destinationColumn(options.bucket ?? getEvidenceBucket());
  const rows = objectKeys.flatMap((objectKey) => {
    const destination = recorded.get(objectKey);
    if (destination) return [{ companyId, kind: "evidence_mirror" as const, objectKey, logStore: JSON.stringify(destination) }];
    return fallback.skip ? [] : [{ companyId, kind: "evidence_mirror" as const, objectKey, logStore: fallback.logStore }];
  });
  if (rows.length === 0) return 0;
  await notifyDeliveryWork(tx as Db, DELIVERY_QUEUES.toolConnectionContentDeletion);
  await tx.insert(storedObjectDeletions).values(rows);
  if (records.length > 0) {
    await tx.update(evidenceMirrorCopies).set({ state: "deleting", updatedAt: new Date() })
      .where(and(eq(evidenceMirrorCopies.companyId, companyId), inArray(evidenceMirrorCopies.objectKey, records.map((r) => r.objectKey))));
  }
  return rows.length;
}

/** Queue Paperclip's own storage copy again after an inline delete failed. */
export async function queuePrimaryObjectDeletion(tx: Pick<Db, "insert">, companyId: string, objectKey: string) {
  await tx.insert(storedObjectDeletions).values({ companyId, kind: "asset", objectKey });
}

export async function requestIssueAttachmentObjectDeletion(tx: Db, input: { companyId: string; issueId: string }) {
  // Lock the issue's asset rows (id order) before reading any mirror record.
  const keys = await lockAssetKeys(tx, and(
    eq(assets.companyId, input.companyId),
    inArray(assets.id, tx.select({ id: issueAttachments.assetId }).from(issueAttachments)
      .where(and(eq(issueAttachments.companyId, input.companyId), eq(issueAttachments.issueId, input.issueId)))),
  ));
  await notifyDeliveryWork(tx, DELIVERY_QUEUES.toolConnectionContentDeletion);
  await tx.execute(sql`insert into ${storedObjectDeletions} (company_id, kind, object_key)
    select asset.company_id, 'asset', asset.object_key from ${assets} asset
      join issue_attachments link on link.asset_id = asset.id
      where link.company_id = ${input.companyId} and link.issue_id = ${input.issueId} and asset.company_id = ${input.companyId}`);
  await queueEvidenceMirrorDeletion(tx, input.companyId, keys);
}

export async function requestCompanyStoredObjectDeletion(tx: Db, companyId: string) {
  // Lock every asset row of the company (id order) before reading any mirror record.
  const keys = await lockAssetKeys(tx, eq(assets.companyId, companyId));
  await notifyDeliveryWork(tx, DELIVERY_QUEUES.toolConnectionContentDeletion);
  await tx.execute(sql`insert into ${storedObjectDeletions} (company_id, kind, log_store, object_key)
    select company_id, 'run_log', log_store, log_ref from ${heartbeatRuns}
      where company_id = ${companyId} and log_ref is not null and log_store is not null
    union all
    select company_id, 'asset', null, object_key from ${assets} where company_id = ${companyId}
    union all
    select company_id, 'asset', null, pending_delete_object_key from ${runnerApiResponseReservations}
      where company_id = ${companyId} and pending_delete_object_key is not null`);
  await queueEvidenceMirrorDeletion(tx, companyId, keys);
  // Copies with a record but no asset (an upload that raced the deletion).
  const orphans = await tx.select({ key: evidenceMirrorCopies.objectKey }).from(evidenceMirrorCopies)
    .where(and(eq(evidenceMirrorCopies.companyId, companyId), eq(evidenceMirrorCopies.state, "uploading")));
  await queueEvidenceMirrorDeletion(tx, companyId, orphans.map((k) => k.key));
}

export function createStoredObjectDeletion(db: Db, deps: {
  runLogStore: () => RunLogStore;
  storage: () => StorageService;
  evidenceBucket?: () => Pick<EvidenceBucket, "deleteAllVersions">;
  retryMs?: number;
  uploadGraceMs?: number;
}) {
  const retryMs = deps.retryMs ?? OBJECT_RETRY_MS;
  const graceMs = deps.uploadGraceMs ?? UPLOAD_GRACE_MS;

  async function reportLastingEvidenceMirrorFailure(row: { companyId: string; objectKey: string }, error: unknown) {
    const reason = error instanceof Error ? error.message.slice(0, 500) : "object deletion failed";
    logger.error({ companyId: row.companyId, objectKey: row.objectKey, reason },
      "evidence-bucket copy of a deleted attachment could not be removed; still retrying");
    await logActivity(db, {
      companyId: row.companyId,
      actorType: "system",
      actorId: "evidence-bucket",
      action: "evidence_bucket.delete_failed",
      entityType: "company",
      entityId: row.companyId,
      details: { objectKey: row.objectKey, attempts: EVIDENCE_MIRROR_ALERT_ATTEMPTS, lastError: reason },
    }).catch((err: unknown) => logger.warn({ err }, "could not record the evidence-bucket delete failure"));
  }

  // Settles copies whose upload record was never closed (crash, or the database was down
  // afterwards): an attachment owns the key -> live copy; none does -> remove the copy.
  async function reconcileUploads() {
    const stale = await db.select().from(evidenceMirrorCopies)
      .where(and(eq(evidenceMirrorCopies.state, "uploading"), lt(evidenceMirrorCopies.createdAt, new Date(Date.now() - graceMs))))
      .limit(OBJECT_BATCH_SIZE);
    for (const record of stale) {
      const [owner] = await db.select({ id: assets.id }).from(assets)
        .where(and(eq(assets.companyId, record.companyId), eq(assets.objectKey, record.objectKey))).limit(1);
      if (owner) {
        await db.update(evidenceMirrorCopies).set({ state: "present", updatedAt: new Date() })
          .where(and(eq(evidenceMirrorCopies.id, record.id), eq(evidenceMirrorCopies.state, "uploading")));
      } else {
        await db.transaction((tx) => queueEvidenceMirrorDeletion(tx as never, record.companyId, [record.objectKey]));
      }
    }
  }

  async function drain(signal: AbortSignal) {
    await reconcileUploads();
    const rows = await db
      .select()
      .from(storedObjectDeletions)
      .where(lte(storedObjectDeletions.notBefore, new Date()))
      .orderBy(asc(storedObjectDeletions.notBefore), asc(storedObjectDeletions.id))
      .limit(OBJECT_BATCH_SIZE);
    let failure: unknown = null;
    for (const row of rows) {
      if (signal.aborted) break;
      try {
        if (row.kind === "run_log") {
          if (!isRunLogStoreType(row.logStore)) throw new Error("run_log_store_unrecognised");
          const store = deps.runLogStore();
          if (!store.remove) throw new Error("run_log_removal_unavailable");
          await store.remove({ store: row.logStore, logRef: row.objectKey }, signal);
        } else if (row.kind === "evidence_mirror") {
          const passStart = new Date();
          await (deps.evidenceBucket ?? getEvidenceBucket)().deleteAllVersions(row.objectKey, signal, parseDestination(row.logStore));
          // A delete only counts once it started after the upload could no longer land:
          //  - the upload landed: any pass that started after it settled;
          //  - it failed or was aborted (it may still have landed): a pass a full grace period after;
          //  - never settled (crash, hung request, unsaved outcome): never closed; rechecked, at most a day apart.
          // Re-read and retire under a row lock, so a settlement cannot slip in between the read and
          // the delete: either it committed first (and a later pass is required), or this retires
          // the record first (and the settlement then finds it gone and queues its own cleanup).
          const retired = await db.transaction(async (tx) => {
            const [record] = await tx.select().from(evidenceMirrorCopies)
              .where(and(eq(evidenceMirrorCopies.companyId, row.companyId), eq(evidenceMirrorCopies.objectKey, row.objectKey)))
              .for("update").limit(1);
            if (record) {
              if (!record.settledAt) {
                // The upload has not reported. Time alone never closes it: check the destination again later.
                const wait = unsettledRecheckDelayMs(Date.now() - record.createdAt.getTime(), graceMs);
                await tx.update(storedObjectDeletions).set({ notBefore: new Date(Date.now() + wait) }).where(eq(storedObjectDeletions.id, row.id));
                return false;
              }
              const needsPassAfter = record.putOutcome === "landed"
                ? new Date(record.settledAt.getTime() + 1)
                : new Date(record.settledAt.getTime() + graceMs);
              if (passStart.getTime() < needsPassAfter.getTime()) {
                await tx.update(storedObjectDeletions).set({ notBefore: needsPassAfter }).where(eq(storedObjectDeletions.id, row.id));
                return false;
              }
              await tx.delete(evidenceMirrorCopies).where(eq(evidenceMirrorCopies.id, record.id));
            }
            await tx.delete(storedObjectDeletions).where(eq(storedObjectDeletions.id, row.id));
            return true;
          });
          if (!retired) continue;
        } else {
          await deps.storage().deleteObject(row.companyId, row.objectKey, { signal, allVersions: true });
        }
        await db.delete(storedObjectDeletions).where(eq(storedObjectDeletions.id, row.id));
      } catch (error) {
        failure ??= error;
        await db
          .update(storedObjectDeletions)
          .set({
            attempts: sql`${storedObjectDeletions.attempts} + 1`,
            lastError: error instanceof Error ? error.message.slice(0, 500) : "object deletion failed",
            notBefore: new Date(Date.now() + retryMs * 2 ** Math.min(row.attempts, 6)),
          })
          .where(eq(storedObjectDeletions.id, row.id));
        if (row.kind === "evidence_mirror" && row.attempts + 1 === EVIDENCE_MIRROR_ALERT_ATTEMPTS) {
          await reportLastingEvidenceMirrorFailure(row, error);
        }
      }
    }
    if (failure) throw failure;
  }

  async function nextDeadline() {
    const [row] = await db
      .select({ at: sql<Date | null>`min(${storedObjectDeletions.notBefore})`.mapWith(storedObjectDeletions.notBefore) })
      .from(storedObjectDeletions);
    const [uploading] = await db
      .select({ at: sql<Date | null>`min(${evidenceMirrorCopies.createdAt})`.mapWith(evidenceMirrorCopies.createdAt) })
      .from(evidenceMirrorCopies)
      .where(eq(evidenceMirrorCopies.state, "uploading"));
    const times = [row?.at?.getTime() ?? null, uploading?.at ? uploading.at.getTime() + graceMs : null].flatMap((t) => (t === null ? [] : [t]));
    return times.length > 0 ? Math.min(...times) : null;
  }

  return { drain, nextDeadline };
}
