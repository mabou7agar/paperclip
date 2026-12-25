import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { activityLog, assets, companies, createDb, issueAttachments, issues, storedObjectDeletions } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { issueService } from "../services/issues.js";
import { createStoredObjectDeletion, queueEvidenceMirrorDeletion, requestCompanyStoredObjectDeletion, requestIssueAttachmentObjectDeletion } from "../services/tool-access/connections/stored-object-deletion.js";
import type { EvidenceBucket } from "../services/evidence-bucket.js";

const embedded = await getEmbeddedPostgresTestSupport();
const describeDb = embedded.supported ? describe : describe.skip;

// The service reads the shared bucket singleton; tests replace it with a fake. Never the live bucket.
const bucket = vi.hoisted(() => ({ configured: true, unknown: false }));
vi.mock("../services/evidence-bucket.js", async (orig) => ({
  ...(await orig<typeof import("../services/evidence-bucket.js")>()),
  getEvidenceBucket: () => ({
    isConfigured: () => bucket.configured,
    deletionTarget: () => bucket.unknown
      ? { kind: "unknown" }
      : bucket.configured ? { kind: "known", destination: { endpoint: "https://fake.invalid", bucket: "b", prefix: "ev/" } } : { kind: "none" },
  }),
}));

describeDb("evidence-bucket copy deletion", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-evidence-mirror-");
    db = createDb(tempDb.connectionString);
  });
  afterAll(async () => { await tempDb?.cleanup(); });

  async function seed(objectKeys: string[]) {
    const companyId = randomUUID();
    const issueId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Co", issuePrefix: `E${companyId.slice(0, 5).replace(/-/g, "")}`, requireBoardApprovalForNewAgents: false });
    await db.insert(issues).values({ id: issueId, companyId, title: "t", status: "todo", priority: "medium" });
    const ids: string[] = [];
    for (const objectKey of objectKeys) {
      const [asset] = await db.insert(assets).values({ companyId, provider: "local_disk", objectKey, contentType: "text/plain", byteSize: 1, sha256: "a".repeat(64), originalFilename: "f.txt" }).returning();
      const [att] = await db.insert(issueAttachments).values({ companyId, issueId, assetId: asset!.id }).returning();
      ids.push(att!.id);
    }
    return { companyId, issueId, ids };
  }

  function fakeBucket(failWith?: string) {
    const deleted: string[] = [];
    const impl: Pick<EvidenceBucket, "deleteAllVersions"> = {
      async deleteAllVersions(key, _signal, destination) { if (failWith) throw new Error(failWith); deleted.push(destination ? `${destination.prefix}${key}` : key); },
    };
    return { deleted, impl };
  }
  const queue = (companyId: string) => db.select().from(storedObjectDeletions).where(eq(storedObjectDeletions.companyId, companyId));

  it("deleting an attachment queues its bucket copy, and the queue removes it", async () => {
    bucket.configured = true;
    const { companyId, ids } = await seed([`${randomUUID()}/one`]);
    const removed = await issueService(db).removeAttachment(ids[0]!);
    const rows = await queue(companyId);
    expect(rows.map((r) => [r.kind, r.objectKey])).toEqual([["evidence_mirror", removed!.objectKey]]);
    const fake = fakeBucket();
    await createStoredObjectDeletion(db, { runLogStore: () => { throw new Error("n/a"); }, storage: () => { throw new Error("n/a"); }, evidenceBucket: () => fake.impl }).drain(new AbortController().signal);
    expect(fake.deleted).toEqual([`ev/${removed!.objectKey}`]);
    expect(await queue(companyId)).toEqual([]);
  });

  it("a failing bucket delete stays queued, is retried with the error recorded, and raises an activity alert", async () => {
    bucket.configured = true;
    const { companyId, ids } = await seed([`${randomUUID()}/two`]);
    await issueService(db).removeAttachment(ids[0]!);
    const failing = fakeBucket("AccessDenied");
    const deletion = createStoredObjectDeletion(db, { runLogStore: () => { throw new Error("n/a"); }, storage: () => { throw new Error("n/a"); }, evidenceBucket: () => failing.impl, retryMs: 0 });
    for (let i = 0; i < 5; i++) await expect(deletion.drain(new AbortController().signal)).rejects.toThrow("AccessDenied");
    const [row] = await queue(companyId);
    expect(row).toMatchObject({ kind: "evidence_mirror", attempts: 5, lastError: "AccessDenied" });
    const alerts = await db.select().from(activityLog).where(eq(activityLog.companyId, companyId));
    expect(alerts.filter((a) => a.action === "evidence_bucket.delete_failed")).toHaveLength(1);
    // Access restored: the next pass removes the copy and clears the row.
    const ok = fakeBucket();
    await createStoredObjectDeletion(db, { runLogStore: () => { throw new Error("n/a"); }, storage: () => { throw new Error("n/a"); }, evidenceBucket: () => ok.impl }).drain(new AbortController().signal);
    expect(ok.deleted).toHaveLength(1);
    expect(await queue(companyId)).toEqual([]);
  });

  it("queues nothing when no bucket is configured", async () => {
    bucket.configured = false;
    const { companyId, ids } = await seed([`${randomUUID()}/three`]);
    await issueService(db).removeAttachment(ids[0]!);
    expect(await queue(companyId)).toEqual([]);
  });

  it("two attachments cannot share one stored file, so deleting one never breaks the other", async () => {
    bucket.configured = true;
    const { companyId, ids, issueId } = await seed([`${randomUUID()}/a`, `${randomUUID()}/b`]);
    const [first] = await db.select().from(issueAttachments).where(eq(issueAttachments.id, ids[0]!));
    // The schema refuses a second attachment on the same asset, and a second asset on the same object key.
    await expect(db.insert(issueAttachments).values({ companyId, issueId, assetId: first!.assetId })).rejects.toThrow();
    const [asset] = await db.select().from(assets).where(eq(assets.id, first!.assetId));
    await expect(db.insert(assets).values({ companyId, provider: "local_disk", objectKey: asset!.objectKey, contentType: "text/plain", byteSize: 1, sha256: "b".repeat(64), originalFilename: "dup.txt" })).rejects.toThrow();
    // Deleting one attachment queues only its own object.
    const removed = await issueService(db).removeAttachment(ids[0]!);
    expect((await queue(companyId)).map((r) => r.objectKey)).toEqual([removed!.objectKey]);
    expect(await issueService(db).getAttachmentById(ids[1]!)).not.toBeNull();
  });

  const newDeletion = (impl: Pick<EvidenceBucket, "deleteAllVersions">) => createStoredObjectDeletion(db, {
    runLogStore: () => { throw new Error("n/a"); }, storage: () => ({ deleteObject: async () => undefined }) as never, evidenceBucket: () => impl, retryMs: 0,
  });

  it("a late copy whose attachment lookup failed is checked later: removed when no asset owns it, kept when one does", async () => {
    bucket.configured = true;
    const orphanKey = `${randomUUID()}/orphan`;
    const { companyId, ids } = await seed([`${randomUUID()}/live`]);
    const [att] = await db.select().from(issueAttachments).where(eq(issueAttachments.id, ids[0]!));
    const [live] = await db.select().from(assets).where(eq(assets.id, att!.assetId));
    await db.transaction(async (tx) => {
      await queueEvidenceMirrorDeletion(tx as never, companyId, [orphanKey], { kind: "evidence_mirror_check" });
      await queueEvidenceMirrorDeletion(tx as never, companyId, [live!.objectKey], { kind: "evidence_mirror_check" });
    });
    const fake = fakeBucket();
    await newDeletion(fake.impl).drain(new AbortController().signal);
    expect(fake.deleted).toContain(`ev/${orphanKey}`);
    expect(fake.deleted).not.toContain(`ev/${live!.objectKey}`);
    expect((await queue(companyId)).filter((r) => r.kind === "evidence_mirror_check")).toEqual([]);
  });

  it("config loss at delete time still queues cleanup for attachment, issue and company deletion, and it completes once config returns", async () => {
    bucket.configured = true;
    bucket.unknown = true; // config file exists but cannot be read
    const a = await seed([`${randomUUID()}/att`]);
    await issueService(db).removeAttachment(a.ids[0]!);
    const i = await seed([`${randomUUID()}/iss`]);
    await db.transaction((tx) => requestIssueAttachmentObjectDeletion(tx as never, { companyId: i.companyId, issueId: i.issueId }));
    const c = await seed([`${randomUUID()}/co`]);
    await db.transaction((tx) => requestCompanyStoredObjectDeletion(tx as never, c.companyId));
    for (const co of [a, i, c]) {
      const rows = (await queue(co.companyId)).filter((r) => r.kind === "evidence_mirror");
      expect(rows).toHaveLength(1);
      expect(rows[0]!.logStore).toBeNull();
    }
    // Still unreadable: the drain keeps the rows and records the error.
    const down = fakeBucket("evidence_bucket_not_configured");
    await expect(newDeletion(down.impl).drain(new AbortController().signal)).rejects.toThrow("evidence_bucket_not_configured");
    expect((await queue(a.companyId))[0]).toMatchObject({ attempts: 1, lastError: "evidence_bucket_not_configured" });
    // Restored: completes.
    bucket.unknown = false;
    const up = fakeBucket();
    await newDeletion(up.impl).drain(new AbortController().signal);
    for (const key of ["att", "iss", "co"]) expect(up.deleted.some((d) => d.endsWith(`/${key}`))).toBe(true);
    for (const co of [a, i, c]) expect((await queue(co.companyId)).filter((r) => r.kind === "evidence_mirror")).toEqual([]);
  });

  it("stores the original destination (no credentials) with each queued copy for issue and company deletion", async () => {
    bucket.configured = true;
    const i = await seed([`${randomUUID()}/iss2`]);
    await db.transaction((tx) => requestIssueAttachmentObjectDeletion(tx as never, { companyId: i.companyId, issueId: i.issueId }));
    const [row] = (await queue(i.companyId)).filter((r) => r.kind === "evidence_mirror");
    expect(JSON.parse(row!.logStore!)).toEqual({ endpoint: "https://fake.invalid", bucket: "b", prefix: "ev/" });
  });

  it("a failed primary delete is queued for retry with the attachment removal", async () => {
    bucket.configured = false;
    const { companyId, ids } = await seed([`${randomUUID()}/primary`]);
    const removed = await issueService(db).removeAttachment(ids[0]!, { primaryDeleteFailed: true });
    expect((await queue(companyId)).map((r) => [r.kind, r.objectKey])).toEqual([["asset", removed!.objectKey]]);
  });
});
