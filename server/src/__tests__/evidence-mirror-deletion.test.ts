import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { activityLog, assets, companies, createDb, evidenceMirrorCopies, issueAttachments, issues, storedObjectDeletions } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { issueService } from "../services/issues.js";
import {
  createStoredObjectDeletion,
  unsettledRecheckDelayMs,
  registerEvidenceMirrorCopy,
  settleEvidenceMirrorCopy,
  requestCompanyStoredObjectDeletion,
  requestIssueAttachmentObjectDeletion,
} from "../services/tool-access/connections/stored-object-deletion.js";
import { createEvidenceBucket, mirrorEvidenceCopy, type EvidenceBucket, type EvidenceBucketClient, type EvidenceDestination } from "../services/evidence-bucket.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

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

  async function seed(objectKeys: string[], options: { record?: EvidenceDestination; settled?: boolean } = {}) {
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
      if (options.record && options.settled) await settleEvidenceMirrorCopy(db, companyId, objectKey, "landed");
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
    const { companyId, ids } = await seed([`${randomUUID()}/one`], { record: A, settled: true }); // uploaded to A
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
    const { companyId, ids } = await seed([`${randomUUID()}/fresh`], { record: A, settled: true });
    await issueService(db).removeAttachment(ids[0]!);
    expect(await queue(companyId)).toHaveLength(1);
    const fake = fakeBucket();
    await run(worker(fake.impl));
    expect(fake.deleted).toHaveLength(1);
  });

  it("a failing bucket delete stays queued, is retried with the error recorded, and raises an activity alert", async () => {
    current.target = { kind: "none" };
    const { companyId, ids } = await seed([`${randomUUID()}/two`], { record: A, settled: true });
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
    expect((await records(raced.companyId))[0]!.settledAt).toBeNull(); // unsettled: never closed on time alone
    // The late PUT lands and settles, which makes the row due; the next pass removes the copy and retires the record.
    expect(await settleEvidenceMirrorCopy(db, raced.companyId, racedKey, "landed")).toBe(true);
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
    await db.insert(evidenceMirrorCopies).values({ companyId: orphanCompany, objectKey: `${randomUUID()}/orphan`, destination: A });
    await db.update(evidenceMirrorCopies).set({ createdAt: new Date(Date.now() - 60 * 60_000) });
    const fake = fakeBucket();
    await run(worker(fake.impl, 60_000));
    expect(fake.deleted.filter((d) => d.includes("orphan"))).toHaveLength(1);
    expect((await records(live.companyId))[0]!.state).toBe("present");
    expect(await queue(live.companyId)).toEqual([]);
  });

  it("settling an upload records its outcome in every state, and only a live record becomes present", async () => {
    const live = await seed([`${randomUUID()}/settle`], { record: A });
    expect(await settleEvidenceMirrorCopy(db, live.companyId, (await records(live.companyId))[0]!.objectKey, "landed")).toBe(true);
    expect((await records(live.companyId))[0]).toMatchObject({ state: "present", putOutcome: "landed" });
    const gone = await seed([`${randomUUID()}/settle2`], { record: A });
    await issueService(db).removeAttachment(gone.ids[0]!);
    const key = (await records(gone.companyId))[0]!.objectKey;
    expect(await settleEvidenceMirrorCopy(db, gone.companyId, key, "failed")).toBe(true);
    expect((await records(gone.companyId))[0]).toMatchObject({ state: "deleting", putOutcome: "failed" });
    expect((await records(gone.companyId))[0]!.settledAt).not.toBeNull();
    expect(await settleEvidenceMirrorCopy(db, gone.companyId, `${randomUUID()}/none`, "landed")).toBe(false);
  });

  it("the removal response reflects what was queued", async () => {
    current.target = { kind: "none" };
    const recorded = await seed([`${randomUUID()}/r1`], { record: A });
    expect((await issueService(db).removeAttachment(recorded.ids[0]!))!.evidenceMirrorQueued).toBe(true);
    const none = await seed([`${randomUUID()}/r2`]);
    expect((await issueService(db).removeAttachment(none.ids[0]!))!.evidenceMirrorQueued).toBe(false);
  });

  describe("upload races (deferred PUT against a fake versioned bucket, real database)", () => {
    let dir: string;
    beforeAll(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "evidence-race-")); });
    afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

    // A bucket whose PUT the test completes by hand. Lists and deletes work on in-memory versions.
    function raceBucket(options: { landOnReject?: boolean; putDeadlineMs?: number } = {}) {
      const configPath = path.join(dir, `${randomUUID()}.json`);
      fs.writeFileSync(configPath, JSON.stringify({ endpoint: A.endpoint, bucket: A.bucket, prefix: "A", accessKeyId: "a", secretAccessKey: "b" }));
      const entries: string[] = [];
      let puts = 0;
      const pending: Array<{ key: string; resolve: () => void; reject: (e: Error) => void }> = [];
      const client = {
        send(command: { constructor: { name: string }; input: Record<string, string> }) {
          const input = command.input;
          switch (command.constructor.name) {
            case "PutObjectCommand":
              puts += 1;
              return new Promise((resolve, reject) => pending.push({
                key: input.Key!,
                resolve: () => { entries.push(input.Key!); resolve({}); },
                reject: (e) => { if (options.landOnReject) entries.push(input.Key!); reject(e); },
              }));
            case "ListObjectVersionsCommand":
              return Promise.resolve({ IsTruncated: false, Versions: entries.filter((k) => k.startsWith(input.Prefix!)).map((k) => ({ Key: k, VersionId: "v" })), DeleteMarkers: [] });
            case "DeleteObjectCommand": {
              const i = entries.indexOf(input.Key!);
              if (i >= 0) entries.splice(i, 1);
              return Promise.resolve({});
            }
            default:
              return Promise.reject(new Error("unexpected command"));
          }
        },
      } as unknown as EvidenceBucketClient;
      const bucket = createEvidenceBucket({ configPath: () => configPath, clientFactory: () => client, putDeadlineMs: options.putDeadlineMs });
      return { bucket, entries, pending, puts: () => puts, configPath };
    }
    const mirror = (bucket: EvidenceBucket, companyId: string, objectKey: string) => mirrorEvidenceCopy(bucket, {
      objectKey, body: Buffer.from("x"), contentType: "text/plain",
      registerCopy: (d) => registerEvidenceMirrorCopy(db, companyId, objectKey, d),
      settleCopy: (o) => settleEvidenceMirrorCopy(db, companyId, objectKey, o),
    });
    const keyOf = async (id: string) => (await db.select({ k: assets.objectKey }).from(issueAttachments).innerJoin(assets, eq(assets.id, issueAttachments.assetId)).where(eq(issueAttachments.id, id)))[0]!.k;
    const until = async (cond: () => boolean | Promise<boolean>) => { for (let i = 0; i < 300 && !(await cond()); i++) await new Promise((r) => setTimeout(r, 10)); if (!(await cond())) throw new Error("until: condition not met"); };
    const realWorker = (bucket: EvidenceBucket, graceMs: number) => createStoredObjectDeletion(db, {
      runLogStore: () => { throw new Error("n/a"); }, storage: () => ({ deleteObject: async () => undefined }) as never,
      evidenceBucket: () => bucket, retryMs: 0, uploadGraceMs: graceMs,
    });
    const hour = 60 * 60_000;
    const age = (companyId: string) => db.update(evidenceMirrorCopies).set({ createdAt: new Date(Date.now() - 2 * hour), settledAt: new Date(Date.now() - 2 * hour) }).where(eq(evidenceMirrorCopies.companyId, companyId));

    it("removal commits before registration: nothing is recorded and no PUT is sent", async () => {
      current.target = { kind: "none" };
      const fake = raceBucket();
      const { companyId, ids } = await seed([`${randomUUID()}/a`]);
      const key = await keyOf(ids[0]!);
      await issueService(db).removeAttachment(ids[0]!);
      await mirror(fake.bucket, companyId, key);
      expect(fake.puts()).toBe(0);
      expect(await records(companyId)).toEqual([]);
    });

    it("registration first, removal and a drain, then the PUT lands: the next pass removes it and nothing remains", async () => {
      current.target = { kind: "none" };
      const fake = raceBucket();
      const { companyId, ids } = await seed([`${randomUUID()}/b`]);
      const key = await keyOf(ids[0]!);
      const mirroring = mirror(fake.bucket, companyId, key);
      await until(() => fake.pending.length === 1);
      await issueService(db).removeAttachment(ids[0]!);
      const w = realWorker(fake.bucket, hour);
      await run(w); // drains before the PUT completes: must not close the record
      expect(await records(companyId)).toHaveLength(1);
      expect(await queue(companyId)).toHaveLength(1);
      fake.pending[0]!.resolve();
      await mirroring;
      expect(fake.entries).toHaveLength(1);
      await db.update(storedObjectDeletions).set({ notBefore: new Date() }).where(eq(storedObjectDeletions.companyId, companyId));
      await run(w);
      expect(fake.entries).toEqual([]);
      expect(await records(companyId)).toEqual([]);
      expect(await queue(companyId)).toEqual([]);
    });

    it("the PUT settles after the grace: the record is not closed meanwhile, the settlement makes the row due, and nothing remains", async () => {
      current.target = { kind: "none" };
      const fake = raceBucket();
      const { companyId, ids } = await seed([`${randomUUID()}/c`]);
      const key = await keyOf(ids[0]!);
      const mirroring = mirror(fake.bucket, companyId, key);
      await until(() => fake.pending.length === 1);
      await issueService(db).removeAttachment(ids[0]!);
      const w = realWorker(fake.bucket, 0); // grace already over
      await run(w);
      expect(await records(companyId)).toHaveLength(1);
      expect(await queue(companyId)).toHaveLength(1);
      fake.pending[0]!.resolve();
      await mirroring;
      expect(fake.entries).toHaveLength(1);
      expect((await queue(companyId))[0]!.notBefore.getTime()).toBeLessThanOrEqual(Date.now());
      await run(w);
      expect(fake.entries).toEqual([]);
      expect(await records(companyId)).toEqual([]);
      expect(await queue(companyId)).toEqual([]);
    });

    it("the PUT is rejected but the object landed: the record stays until a delete a full grace period after settlement", async () => {
      current.target = { kind: "none" };
      const fake = raceBucket({ landOnReject: true });
      const { companyId, ids } = await seed([`${randomUUID()}/d`]);
      const key = await keyOf(ids[0]!);
      const mirroring = mirror(fake.bucket, companyId, key);
      await until(() => fake.pending.length === 1);
      await issueService(db).removeAttachment(ids[0]!);
      fake.pending[0]!.reject(new Error("socket hang up"));
      await mirroring;
      expect(fake.entries).toHaveLength(1); // object present although the PUT failed
      const w = realWorker(fake.bucket, hour);
      expect((await queue(companyId))[0]!.notBefore.getTime()).toBeGreaterThan(Date.now() + 5 * 60_000); // due a (default) grace period after the failure
      await db.update(storedObjectDeletions).set({ notBefore: new Date() }).where(eq(storedObjectDeletions.companyId, companyId));
      await run(w);
      expect(fake.entries).toEqual([]); // removed by this pass...
      expect(await records(companyId)).toHaveLength(1); // ...but not trusted: the record waits for a later pass
      expect(await queue(companyId)).toHaveLength(1);
      fake.entries.push(`A/${key}`); // something still lands later
      await age(companyId);
      await db.update(storedObjectDeletions).set({ notBefore: new Date() }).where(eq(storedObjectDeletions.companyId, companyId));
      await run(w);
      expect(fake.entries).toEqual([]);
      expect(await records(companyId)).toEqual([]);
      expect(await queue(companyId)).toEqual([]);
    });

    // A client that ignores the abort, then lands while every settlement write fails.
    async function ignoredAbortThenUnsavedLanding(options: { removeAttachment: boolean }) {
      current.target = { kind: "none" };
      const fake = raceBucket({ putDeadlineMs: 20 });
      const { companyId, ids } = await seed([`${randomUUID()}/ignored`]);
      const key = await keyOf(ids[0]!);
      const failingSettle = mirrorEvidenceCopy(fake.bucket, {
        objectKey: key, body: Buffer.from("x"), contentType: "text/plain",
        registerCopy: (d) => registerEvidenceMirrorCopy(db, companyId, key, d),
        settleCopy: async () => { throw new Error("database unavailable"); },
      });
      await until(() => fake.pending.length === 1);
      if (options.removeAttachment) await issueService(db).removeAttachment(ids[0]!);
      await new Promise((r) => setTimeout(r, 120)); // deadline and a (short) grace pass; the request never ended
      const first = realWorker(fake.bucket, 60);
      await run(first);
      if (options.removeAttachment) {
        expect(await records(companyId)).toHaveLength(1); // both rows survive the grace
        expect(await queue(companyId)).toHaveLength(1);
      }
      fake.pending[0]!.resolve(); // the copy lands; the settlement write fails
      await failingSettle;
      expect(fake.entries).toHaveLength(1);
      expect((await records(companyId))[0]!.settledAt).toBeNull();
      return { fake, companyId, key };
    }

    it("a client that ignores the abort lands later while settlement writes fail: after a restart the next due pass removes the copy at the original destination", async () => {
      const { fake, companyId, key } = await ignoredAbortThenUnsavedLanding({ removeAttachment: true });
      // Restart: a new worker instance, the config now points elsewhere, the database is back.
      fs.writeFileSync(fake.configPath, JSON.stringify({ endpoint: A.endpoint, bucket: A.bucket, prefix: "Z", accessKeyId: "a", secretAccessKey: "b" }));
      fs.utimesSync(fake.configPath, new Date(), new Date(Date.now() + 5000));
      await db.update(storedObjectDeletions).set({ notBefore: new Date() }).where(eq(storedObjectDeletions.companyId, companyId));
      await run(realWorker(fake.bucket, 60));
      expect(fake.entries).toEqual([]); // gone from A/, found through the recorded destination
      expect(key).toBeTruthy();
      // The record is still unsettled, so it stays and is rechecked later (the accepted daily check).
      expect(await records(companyId)).toHaveLength(1);
      const [row] = await queue(companyId);
      expect(row!.notBefore.getTime()).toBeGreaterThan(Date.now());
    });

    it("live control: the same sequence with an attachment that still exists keeps its copy and queues nothing", async () => {
      const { fake, companyId } = await ignoredAbortThenUnsavedLanding({ removeAttachment: false });
      await run(realWorker(fake.bucket, 60));
      expect(fake.entries).toHaveLength(1);
      expect(await queue(companyId)).toEqual([]);
    });

    for (const outcome of ["landed", "failed"] as const) {
      it(`a ${outcome} settlement makes the waiting queue row due ${outcome === "landed" ? "now" : "after a full grace period"}, and both rows are then retired`, async () => {
        current.target = { kind: "none" };
        const fake = raceBucket();
        const { companyId, ids } = await seed([`${randomUUID()}/due-${outcome}`], { record: A });
        const key = await keyOf(ids[0]!);
        await issueService(db).removeAttachment(ids[0]!);
        await db.update(storedObjectDeletions).set({ notBefore: new Date(Date.now() + 20 * hour) }).where(eq(storedObjectDeletions.companyId, companyId));
        const graceMs = 60_000;
        const before = Date.now();
        expect(await settleEvidenceMirrorCopy(db, companyId, key, outcome, graceMs)).toBe(true);
        const due = (await queue(companyId))[0]!.notBefore.getTime();
        if (outcome === "landed") expect(due).toBeLessThanOrEqual(Date.now());
        else { expect(due).toBeGreaterThanOrEqual(before + graceMs); expect(due).toBeLessThanOrEqual(Date.now() + graceMs); }
        // Time passes: the pass that retires it starts after the required point.
        await db.update(evidenceMirrorCopies).set({ settledAt: new Date(Date.now() - 2 * hour) }).where(eq(evidenceMirrorCopies.companyId, companyId));
        await db.update(storedObjectDeletions).set({ notBefore: new Date() }).where(eq(storedObjectDeletions.companyId, companyId));
        await run(realWorker(fake.bucket, graceMs));
        expect(await records(companyId)).toEqual([]);
        expect(await queue(companyId)).toEqual([]);
      });
    }

    it("an unsettled record is rechecked after its age: at least the grace, growing with age, never more than a day", async () => {
      expect(unsettledRecheckDelayMs(1_000, 600_000)).toBe(600_000);
      expect(unsettledRecheckDelayMs(2 * hour, 600_000)).toBe(2 * hour);
      expect(unsettledRecheckDelayMs(5 * 24 * hour, 600_000)).toBe(24 * hour);
      current.target = { kind: "none" };
      const fake = raceBucket();
      const { companyId, ids } = await seed([`${randomUUID()}/recheck`], { record: A });
      await issueService(db).removeAttachment(ids[0]!);
      await db.update(evidenceMirrorCopies).set({ createdAt: new Date(Date.now() - 2 * hour) }).where(eq(evidenceMirrorCopies.companyId, companyId));
      await run(realWorker(fake.bucket, 60_000));
      const delay = (await queue(companyId))[0]!.notBefore.getTime() - Date.now();
      expect(delay).toBeGreaterThan(2 * hour - 60_000);
      expect(delay).toBeLessThanOrEqual(2 * hour + 60_000);
    });

    it("a copy that was never sent is settled as failed and its record is retired once the attachment is deleted", async () => {
      current.target = { kind: "none" };
      const fake = raceBucket();
      const { companyId, ids } = await seed([`${randomUUID()}/notsent`]);
      const key = await keyOf(ids[0]!);
      // Registration happens, then the config no longer matches the recorded destination: nothing is sent.
      const bucket = Object.assign(Object.create(fake.bucket), { destination: () => ({ ...A, prefix: "other/" }) }) as EvidenceBucket;
      await mirror(bucket, companyId, key);
      expect(fake.puts()).toBe(0);
      expect((await records(companyId))[0]).toMatchObject({ putOutcome: "failed" });
      await issueService(db).removeAttachment(ids[0]!);
      await db.update(evidenceMirrorCopies).set({ settledAt: new Date(Date.now() - 2 * hour) }).where(eq(evidenceMirrorCopies.companyId, companyId));
      await run(realWorker(fake.bucket, 60_000));
      expect(await records(companyId)).toEqual([]);
      expect(await queue(companyId)).toEqual([]);
    });

    it("a settlement that commits while the worker is retiring the record forces a later pass instead of being lost", async () => {
      current.target = { kind: "none" };
      const fake = raceBucket();
      const { companyId, ids } = await seed([`${randomUUID()}/overlap`]);
      const key = await keyOf(ids[0]!);
      const mirroring = mirror(fake.bucket, companyId, key);
      await until(() => fake.pending.length === 1);
      fake.pending[0]!.reject(new Error("socket hang up"));
      await mirroring; // recorded as failed
      await issueService(db).removeAttachment(ids[0]!);
      await db.update(evidenceMirrorCopies).set({ settledAt: new Date(Date.now() - 2 * hour) }).where(eq(evidenceMirrorCopies.companyId, companyId));
      // The late PUT's settlement holds the record lock, as the worker finishes its delete pass.
      let release!: () => void;
      const gate = new Promise<void>((r) => { release = r; });
      let locked!: () => void;
      const lockTaken = new Promise<void>((r) => { locked = r; });
      const settling = db.transaction(async (tx) => {
        await tx.select().from(evidenceMirrorCopies).where(eq(evidenceMirrorCopies.companyId, companyId)).for("update");
        locked();
        await gate;
        fake.entries.push(`A/${key}`); // the copy lands
        await tx.update(evidenceMirrorCopies).set({ settledAt: new Date(), putOutcome: "landed" }).where(eq(evidenceMirrorCopies.companyId, companyId));
      });
      await lockTaken;
      const w = realWorker(fake.bucket, 60);
      const draining = run(w);
      await new Promise((r) => setTimeout(r, 300)); // the worker has finished its bucket pass and waits on the lock
      release();
      await settling;
      await draining;
      expect(fake.entries).toHaveLength(1); // still there: that pass started before the landing
      expect(await records(companyId)).toHaveLength(1);
      expect(await queue(companyId)).toHaveLength(1);
      await db.update(storedObjectDeletions).set({ notBefore: new Date() }).where(eq(storedObjectDeletions.companyId, companyId));
      await run(w);
      expect(fake.entries).toEqual([]);
      expect(await records(companyId)).toEqual([]);
      expect(await queue(companyId)).toEqual([]);
    });

    it("a live attachment keeps its copy in each ordering", async () => {
      current.target = { kind: "none" };
      const fake = raceBucket();
      const { companyId, ids } = await seed([`${randomUUID()}/live`]);
      const key = await keyOf(ids[0]!);
      const mirroring = mirror(fake.bucket, companyId, key);
      await until(() => fake.pending.length === 1);
      fake.pending[0]!.resolve();
      await mirroring;
      expect((await records(companyId))[0]).toMatchObject({ state: "present", putOutcome: "landed" });
      await db.update(evidenceMirrorCopies).set({ createdAt: new Date(Date.now() - 2 * hour) });
      await run(realWorker(fake.bucket, 60_000));
      expect(fake.entries).toHaveLength(1);
      expect(await queue(companyId)).toEqual([]);
    });

    // The removal paths and registration serialize on the asset row.
    async function holdRegistration<T>(companyId: string, objectKey: string, during: () => Promise<T>) {
      let release!: () => void;
      const gate = new Promise<void>((r) => { release = r; });
      let locked!: () => void;
      const lockTaken = new Promise<void>((r) => { locked = r; });
      const registering = db.transaction(async (tx) => {
        await tx.select({ id: assets.id }).from(assets).where(eq(assets.objectKey, objectKey)).for("update");
        await tx.insert(evidenceMirrorCopies).values({ companyId, objectKey, destination: A });
        locked();
        await gate;
      });
      await lockTaken;
      const removal = during();
      const settled = await Promise.race([removal.then(() => "done"), new Promise((r) => setTimeout(() => r("blocked"), 400))]);
      release();
      await registering;
      await removal;
      return settled;
    }

    it("attachment removal waits for a registration in progress, then queues its recorded copy", async () => {
      current.target = { kind: "none" };
      const { companyId, ids } = await seed([`${randomUUID()}/lock1`]);
      const key = await keyOf(ids[0]!);
      expect(await holdRegistration(companyId, key, () => issueService(db).removeAttachment(ids[0]!))).toBe("blocked");
      expect((await queue(companyId)).map((r) => JSON.parse(r.logStore!).prefix)).toEqual(["A/"]);
    });

    it("issue deletion waits for a registration in progress, then queues its recorded copy", async () => {
      current.target = { kind: "none" };
      const { companyId, issueId, ids } = await seed([`${randomUUID()}/lock2`]);
      const key = await keyOf(ids[0]!);
      expect(await holdRegistration(companyId, key, () => db.transaction((tx) => requestIssueAttachmentObjectDeletion(tx as never, { companyId, issueId })))).toBe("blocked");
      expect((await queue(companyId)).filter((r) => r.kind === "evidence_mirror").map((r) => JSON.parse(r.logStore!).prefix)).toEqual(["A/"]);
    });

    it("company deletion waits for a registration in progress, then queues its recorded copy", async () => {
      current.target = { kind: "none" };
      const { companyId, ids } = await seed([`${randomUUID()}/lock3`]);
      const key = await keyOf(ids[0]!);
      expect(await holdRegistration(companyId, key, () => db.transaction((tx) => requestCompanyStoredObjectDeletion(tx as never, companyId)))).toBe("blocked");
      expect((await queue(companyId)).filter((r) => r.kind === "evidence_mirror").map((r) => JSON.parse(r.logStore!).prefix)).toEqual(["A/"]);
    });

    it("registration waits for an issue deletion that removes the asset, then records nothing", async () => {
      current.target = { kind: "none" };
      const { companyId, issueId, ids } = await seed([`${randomUUID()}/lock4`]);
      const key = await keyOf(ids[0]!);
      let release!: () => void;
      const gate = new Promise<void>((r) => { release = r; });
      let locked!: () => void;
      const lockTaken = new Promise<void>((r) => { locked = r; });
      const deleting = db.transaction(async (tx) => {
        await requestIssueAttachmentObjectDeletion(tx as never, { companyId, issueId });
        await tx.delete(issueAttachments).where(eq(issueAttachments.id, ids[0]!));
        await tx.delete(assets).where(eq(assets.objectKey, key));
        locked();
        await gate;
      });
      await lockTaken;
      const registering = registerEvidenceMirrorCopy(db, companyId, key, A);
      expect(await Promise.race([registering, new Promise((r) => setTimeout(() => r("blocked"), 400))])).toBe("blocked");
      release();
      await deleting;
      expect(await registering).toBe(false);
      expect(await records(companyId)).toEqual([]);
    });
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
