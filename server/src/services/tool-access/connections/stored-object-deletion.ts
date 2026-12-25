import { and, asc, eq, inArray, lt, lte, sql } from "drizzle-orm";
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

/** Record a copy and its destination before it is uploaded. Throws if it cannot be recorded. */
export async function registerEvidenceMirrorCopy(db: Pick<Db, "insert">, companyId: string, objectKey: string, destination: EvidenceDestination) {
  await db.insert(evidenceMirrorCopies).values({ companyId, objectKey, destination })
    .onConflictDoUpdate({ target: [evidenceMirrorCopies.companyId, evidenceMirrorCopies.objectKey], set: { destination, updatedAt: new Date() } });
}

/** Settle an uploaded copy as live, unless its attachment was deleted meanwhile (state "deleting"). */
export async function markEvidenceMirrorPresent(db: Pick<Db, "update">, companyId: string, objectKey: string) {
  await db.update(evidenceMirrorCopies).set({ state: "present", updatedAt: new Date() })
    .where(and(eq(evidenceMirrorCopies.companyId, companyId), eq(evidenceMirrorCopies.objectKey, objectKey), eq(evidenceMirrorCopies.state, "uploading")));
}

/**
 * Queue removal of the evidence-bucket copies of these attachments (all versions), at the
 * destination recorded when each was uploaded. Attachments mirrored before records existed
 * fall back to the current config; nothing is queued only when no bucket was ever configured.
 */
export async function queueEvidenceMirrorDeletion(
  tx: Pick<Db, "insert" | "select" | "update">,
  companyId: string,
  objectKeys: string[],
  options: { bucket?: Pick<EvidenceBucket, "deletionTarget"> } = {},
) {
  if (objectKeys.length === 0) return;
  const records = await tx.select().from(evidenceMirrorCopies)
    .where(and(eq(evidenceMirrorCopies.companyId, companyId), inArray(evidenceMirrorCopies.objectKey, objectKeys)));
  const recorded = new Map(records.map((r) => [r.objectKey, r.destination]));
  const fallback = destinationColumn(options.bucket ?? getEvidenceBucket());
  const rows = objectKeys.flatMap((objectKey) => {
    const destination = recorded.get(objectKey);
    if (destination) return [{ companyId, kind: "evidence_mirror" as const, objectKey, logStore: JSON.stringify(destination) }];
    return fallback.skip ? [] : [{ companyId, kind: "evidence_mirror" as const, objectKey, logStore: fallback.logStore }];
  });
  if (rows.length === 0) return;
  await notifyDeliveryWork(tx as Db, DELIVERY_QUEUES.toolConnectionContentDeletion);
  await tx.insert(storedObjectDeletions).values(rows);
  if (records.length > 0) {
    await tx.update(evidenceMirrorCopies).set({ state: "deleting", updatedAt: new Date() })
      .where(and(eq(evidenceMirrorCopies.companyId, companyId), inArray(evidenceMirrorCopies.objectKey, records.map((r) => r.objectKey))));
  }
}

/** Queue Paperclip's own storage copy again after an inline delete failed. */
export async function queuePrimaryObjectDeletion(tx: Pick<Db, "insert">, companyId: string, objectKey: string) {
  await tx.insert(storedObjectDeletions).values({ companyId, kind: "asset", objectKey });
}

export async function requestIssueAttachmentObjectDeletion(tx: Db, input: { companyId: string; issueId: string }) {
  await notifyDeliveryWork(tx, DELIVERY_QUEUES.toolConnectionContentDeletion);
  await tx.execute(sql`insert into ${storedObjectDeletions} (company_id, kind, object_key)
    select asset.company_id, 'asset', asset.object_key from ${assets} asset
      join issue_attachments link on link.asset_id = asset.id
      where link.company_id = ${input.companyId} and link.issue_id = ${input.issueId} and asset.company_id = ${input.companyId}`);
  const keys = await tx.select({ key: assets.objectKey }).from(assets)
    .innerJoin(issueAttachments, eq(issueAttachments.assetId, assets.id))
    .where(and(eq(issueAttachments.companyId, input.companyId), eq(issueAttachments.issueId, input.issueId), eq(assets.companyId, input.companyId)));
  await queueEvidenceMirrorDeletion(tx, input.companyId, keys.map((k) => k.key));
}

export async function requestCompanyStoredObjectDeletion(tx: Db, companyId: string) {
  await notifyDeliveryWork(tx, DELIVERY_QUEUES.toolConnectionContentDeletion);
  await tx.execute(sql`insert into ${storedObjectDeletions} (company_id, kind, log_store, object_key)
    select company_id, 'run_log', log_store, log_ref from ${heartbeatRuns}
      where company_id = ${companyId} and log_ref is not null and log_store is not null
    union all
    select company_id, 'asset', null, object_key from ${assets} where company_id = ${companyId}
    union all
    select company_id, 'asset', null, pending_delete_object_key from ${runnerApiResponseReservations}
      where company_id = ${companyId} and pending_delete_object_key is not null`);
  const keys = await tx.select({ key: assets.objectKey }).from(assets).where(eq(assets.companyId, companyId));
  await queueEvidenceMirrorDeletion(tx, companyId, keys.map((k) => k.key));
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
        await markEvidenceMirrorPresent(db, record.companyId, record.objectKey);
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
          await (deps.evidenceBucket ?? getEvidenceBucket)().deleteAllVersions(row.objectKey, signal, parseDestination(row.logStore));
          // An upload that started before the delete may still land. Repeat the delete once the
          // upload grace has passed, then drop the record.
          const [record] = await db.select().from(evidenceMirrorCopies)
            .where(and(eq(evidenceMirrorCopies.companyId, row.companyId), eq(evidenceMirrorCopies.objectKey, row.objectKey))).limit(1);
          if (record) {
            const settleAt = record.createdAt.getTime() + graceMs;
            if (Date.now() < settleAt) {
              await db.update(storedObjectDeletions).set({ notBefore: new Date(settleAt) }).where(eq(storedObjectDeletions.id, row.id));
              continue;
            }
            await db.delete(evidenceMirrorCopies).where(eq(evidenceMirrorCopies.id, record.id));
          }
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
