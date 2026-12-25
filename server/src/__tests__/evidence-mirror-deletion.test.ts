import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { activityLog, assets, companies, createDb, evidenceMirrorCopies, issueAttachments, issues, storedObjectDeletions } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { issueService } from "../services/issues.js";
import {
  createStoredObjectDeletion,
  markEvidenceMirrorPresent,
  registerEvidenceMirrorCopy,
  requestCompanyStoredObjectDeletion,
  requestIssueAttachmentObjectDeletion,
} from "../services/tool-access/connections/stored-object-deletion.js";
import type { EvidenceBucket, EvidenceDestination } from "../services/evidence-bucket.js";

const embedded = await getEmbeddedPostgresTestSupport();
const describeDb = embedded.supported ? describe : describe.skip;

const A: EvidenceDestination = { endpoint: "https://fake.invalid", bucket: "b", prefix: "A/" };
const B: EvidenceDestination = { endpoint: "https://fake.invalid", bucket: "b", prefix: "B/" };

// The services read the shared bucket singleton; tests replace it with a fake target. Never the live bucket.
const current = vi.hoisted(() => ({ target: { kind: "none" } as { kind: "none" } | { kind: "unknown" } | { kind: "known"; destination: unknown } }));
vi.mock("../services/evidence-bucket.js", async (orig) => ({
  ...(await orig<typeof import("../services/evidence-bucket.js")>()),
  getEvidenceBucket: () => ({ deletionTarget: () => current.target }),
}));

describeDb("evidence-bucket copy deletion", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-evidence-mirror-");
    db = createDb(tempDb.connectionString);
  });
  afterAll(async () => { await tempDb?.cleanup(); });

  async function seed(objectKeys: string[], options: { record?: EvidenceDestination } = {}) {
    const companyId = randomUUID();
    const issueId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Co", issuePrefix: `E${companyId.slice(0, 5).replace(/-/g, "")}`, requireBoardApprovalForNewAgents: false });
    await db.insert(issues).values({ id: issueId, companyId, title: "t", status: "todo", priority: "medium" });
    const ids: string[] = [];
    for (const objectKey of objectKeys) {
      const [asset] = await db.insert(assets).values({ companyId, provider: "local_disk", objectKey, contentType: "text/plain", byteSize: 1, sha256: "a".repeat(64), originalFilename: "f.txt" }).returning();
      const [att] = await db.insert(issueAttachments).values({ companyId, issueId, assetId: asset!.id }).returning();
      ids.push(att!.id);
      if (options.record) await registerEvidenceMirrorCopy(db, companyId, objectKey, options.record);
    }
    return { companyId, issueId, ids };
  }

  function fakeBucket(failWith?: string) {
    const deleted: string[] = [];
    const impl: Pick<EvidenceBucket, "deleteAllVersions"> = {
      async deleteAllVersions(key, _signal, destination) {
        if (failWith) throw new Error(failWith);
        deleted.push(`${destination?.prefix ?? "?"}${key}`);
      },
    };
    return { deleted, impl };
  }
  const queue = (companyId: string) => db.select().from(storedObjectDeletions).where(eq(storedObjectDeletions.companyId, companyId));
  const records = (companyId: string) => db.select().from(evidenceMirrorCopies).where(eq(evidenceMirrorCopies.companyId, companyId));
  const worker = (impl: Pick<EvidenceBucket, "deleteAllVersions">, uploadGraceMs = 0) => createStoredObjectDeletion(db, {
    runLogStore: () => { throw new Error("n/a"); }, storage: () => ({ deleteObject: async () => undefined }) as never,
    evidenceBucket: () => impl, retryMs: 0, uploadGraceMs,
  });
  const run = (w: ReturnType<typeof worker>) => w.drain(new AbortController().signal);

  it("deleting an attachment queues its bucket copy at the recorded destination, even after the config changed", async () => {
    current.target = { kind: "known", destination: B }; // config now points at B
    const { companyId, ids } = await seed([`${randomUUID()}/one`], { record: A }); // uploaded to A
    const removed = await issueService(db).removeAttachment(ids[0]!);
    const rows = await queue(companyId);
    expect(rows.map((r) => [r.kind, r.objectKey, JSON.parse(r.logStore!).prefix])).toEqual([["evidence_mirror", removed!.objectKey, "A/"]]);
    const fake = fakeBucket();
    await run(worker(fake.impl));
    expect(fake.deleted).toEqual([`A/${removed!.objectKey}`]);
    expect(await queue(companyId)).toEqual([]);
    expect(await records(companyId)).toEqual([]);
  });

  it("works in a fresh process with no config at all: the record carries the destination", async () => {
    current.target = { kind: "none" };
    const { companyId, ids } = await seed([`${randomUUID()}/fresh`], { record: A });
    await issueService(db).removeAttachment(ids[0]!);
    expect(await queue(companyId)).toHaveLength(1);
    const fake = fakeBucket();
    await run(worker(fake.impl));
    expect(fake.deleted).toHaveLength(1);
  });

  it("a failing bucket delete stays queued, is retried with the error recorded, and raises an activity alert", async () => {
    current.target = { kind: "none" };
    const { companyId, ids } = await seed([`${randomUUID()}/two`], { record: A });
    await issueService(db).removeAttachment(ids[0]!);
    const deletion = worker(fakeBucket("AccessDenied").impl);
    for (let i = 0; i < 5; i++) await expect(run(deletion)).rejects.toThrow("AccessDenied");
    const [row] = await queue(companyId);
    expect(row).toMatchObject({ kind: "evidence_mirror", attempts: 5, lastError: "AccessDenied" });
    const alerts = await db.select().from(activityLog).where(eq(activityLog.companyId, companyId));
    expect(alerts.filter((a) => a.action === "evidence_bucket.delete_failed")).toHaveLength(1);
    const ok = fakeBucket();
    await run(worker(ok.impl));
    expect(ok.deleted).toHaveLength(1);
    expect(await queue(companyId)).toEqual([]);
  });

  it("queues nothing when no bucket was ever configured and no copy was recorded", async () => {
    current.target = { kind: "none" };
    const { companyId, ids } = await seed([`${randomUUID()}/three`]);
    await issueService(db).removeAttachment(ids[0]!);
    expect(await queue(companyId)).toEqual([]);
  });

  it("older attachments with no record fall back to the current config, and to an unknown destination when it is unreadable", async () => {
    current.target = { kind: "known", destination: B };
    const known = await seed([`${randomUUID()}/legacy`]);
    await issueService(db).removeAttachment(known.ids[0]!);
    expect(JSON.parse((await queue(known.companyId))[0]!.logStore!).prefix).toBe("B/");
    current.target = { kind: "unknown" };
    const unknown = await seed([`${randomUUID()}/legacy2`]);
    await issueService(db).removeAttachment(unknown.ids[0]!);
    expect((await queue(unknown.companyId))[0]).toMatchObject({ kind: "evidence_mirror", logStore: null });
    // Until the config is readable the delete keeps failing and stays queued.
    await expect(run(worker(fakeBucket("evidence_bucket_not_configured").impl))).rejects.toThrow("evidence_bucket_not_configured");
    expect((await queue(unknown.companyId))).toHaveLength(1);
  });

  it("a copy that lands after the delete drained is removed on the next pass, and a live attachment is untouched", async () => {
    current.target = { kind: "none" };
    const live = await seed([`${randomUUID()}/live`], { record: A });
    const racedKey = `${randomUUID()}/raced`;
    const raced = await seed([racedKey], { record: A }); // upload in flight (state uploading)
    const hits = (fake: { deleted: string[] }) => fake.deleted.filter((d) => d.includes(racedKey));
    await issueService(db).removeAttachment(raced.ids[0]!);
    const fake = fakeBucket();
    const w = worker(fake.impl, 60 * 60_000); // upload grace not over
    await run(w);
    expect(hits(fake)).toHaveLength(1); // first pass: nothing landed yet
    expect(await queue(raced.companyId)).toHaveLength(1); // kept for a second pass
    expect((await records(raced.companyId))[0]!.state).toBe("deleting");
    // The late PUT lands; grace is over; the second pass removes it and closes the record.
    await db.update(evidenceMirrorCopies).set({ createdAt: new Date(Date.now() - 2 * 60 * 60_000) }).where(eq(evidenceMirrorCopies.companyId, raced.companyId));
    await db.update(storedObjectDeletions).set({ notBefore: new Date() }).where(eq(storedObjectDeletions.companyId, raced.companyId));
    await run(w);
    expect(hits(fake)).toHaveLength(2);
    expect(await queue(raced.companyId)).toEqual([]);
    expect(await records(raced.companyId)).toEqual([]);
    expect((await records(live.companyId))[0]!.state).toBe("uploading"); // control: live copy never queued
    expect(await queue(live.companyId)).toEqual([]);
  });

  it("an upload whose record was never settled (crash, database outage) is reconciled: removed if no attachment owns it, kept if one does", async () => {
    current.target = { kind: "none" };
    const live = await seed([`${randomUUID()}/owned`], { record: A });
    const orphanCompany = randomUUID();
    await registerEvidenceMirrorCopy(db, orphanCompany, `${randomUUID()}/orphan`, A);
    await db.update(evidenceMirrorCopies).set({ createdAt: new Date(Date.now() - 60 * 60_000) });
    const fake = fakeBucket();
    await run(worker(fake.impl, 60_000));
    expect(fake.deleted.filter((d) => d.includes("orphan"))).toHaveLength(1);
    expect((await records(live.companyId))[0]!.state).toBe("present");
    expect(await queue(live.companyId)).toEqual([]);
  });

  it("marks a settled upload present only while it is still uploading", async () => {
    const { companyId, ids } = await seed([`${randomUUID()}/settle`], { record: A });
    const [att] = await db.select().from(issueAttachments).where(eq(issueAttachments.id, ids[0]!));
    const [asset] = await db.select().from(assets).where(eq(assets.id, att!.assetId));
    await issueService(db).removeAttachment(ids[0]!);
    await markEvidenceMirrorPresent(db, companyId, asset!.objectKey);
    expect((await records(companyId))[0]!.state).toBe("deleting");
  });

  it("issue and company deletion queue each copy at its recorded destination", async () => {
    current.target = { kind: "none" };
    const i = await seed([`${randomUUID()}/iss`], { record: A });
    await db.transaction((tx) => requestIssueAttachmentObjectDeletion(tx as never, { companyId: i.companyId, issueId: i.issueId }));
    const c = await seed([`${randomUUID()}/co`], { record: B });
    await db.transaction((tx) => requestCompanyStoredObjectDeletion(tx as never, c.companyId));
    expect((await queue(i.companyId)).filter((r) => r.kind === "evidence_mirror").map((r) => JSON.parse(r.logStore!).prefix)).toEqual(["A/"]);
    expect((await queue(c.companyId)).filter((r) => r.kind === "evidence_mirror").map((r) => JSON.parse(r.logStore!).prefix)).toEqual(["B/"]);
  });

  it("two attachments cannot share one stored file, so deleting one never breaks the other", async () => {
    current.target = { kind: "known", destination: A };
    const { companyId, ids, issueId } = await seed([`${randomUUID()}/a`, `${randomUUID()}/b`]);
    const [first] = await db.select().from(issueAttachments).where(eq(issueAttachments.id, ids[0]!));
    await expect(db.insert(issueAttachments).values({ companyId, issueId, assetId: first!.assetId })).rejects.toThrow();
    const [asset] = await db.select().from(assets).where(eq(assets.id, first!.assetId));
    await expect(db.insert(assets).values({ companyId, provider: "local_disk", objectKey: asset!.objectKey, contentType: "text/plain", byteSize: 1, sha256: "b".repeat(64), originalFilename: "dup.txt" })).rejects.toThrow();
    const removed = await issueService(db).removeAttachment(ids[0]!);
    expect((await queue(companyId)).map((r) => r.objectKey)).toEqual([removed!.objectKey]);
    expect(await issueService(db).getAttachmentById(ids[1]!)).not.toBeNull();
  });

  it("a failed primary delete is queued for retry with the attachment removal", async () => {
    current.target = { kind: "none" };
    const { companyId, ids } = await seed([`${randomUUID()}/primary`]);
    const removed = await issueService(db).removeAttachment(ids[0]!, { primaryDeleteFailed: true });
    expect((await queue(companyId)).map((r) => [r.kind, r.objectKey])).toEqual([["asset", removed!.objectKey]]);
  });
});
