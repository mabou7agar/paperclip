import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createEvidenceBucket, mirrorEvidenceCopy, type EvidenceDestination, type EvidenceBucketClient } from "../services/evidence-bucket.js";

// A fake versioned bucket: never talks to the network or the live bucket.
function fakeVersionedBucket(options: { failDeletes?: boolean; keepVersionsAfterDelete?: boolean } = {}) {
  type Entry = { key: string; versionId: string; marker: boolean };
  const entries: Entry[] = [];
  let n = 0;
  const client = {
    async send(command: { constructor: { name: string }; input: Record<string, unknown> }) {
      const input = command.input;
      switch (command.constructor.name) {
        case "PutObjectCommand":
          entries.push({ key: input.Key as string, versionId: `v${++n}`, marker: false });
          return {};
        case "ListObjectVersionsCommand": {
          const prefix = input.Prefix as string;
          const matching = entries.filter((e) => e.key.startsWith(prefix));
          return {
            IsTruncated: false,
            Versions: matching.filter((e) => !e.marker).map((e) => ({ Key: e.key, VersionId: e.versionId })),
            DeleteMarkers: matching.filter((e) => e.marker).map((e) => ({ Key: e.key, VersionId: e.versionId })),
          };
        }
        case "DeleteObjectCommand": {
          if (options.failDeletes) throw new Error("AccessDenied");
          if (options.keepVersionsAfterDelete) return {};
          if (input.VersionId) {
            const i = entries.findIndex((e) => e.key === input.Key && e.versionId === input.VersionId);
            if (i >= 0) entries.splice(i, 1);
          } else {
            entries.push({ key: input.Key as string, versionId: `m${++n}`, marker: true });
          }
          return {};
        }
        default:
          throw new Error(`unexpected ${command.constructor.name}`);
      }
    },
  } as unknown as EvidenceBucketClient;
  return { client, entries };
}

describe("evidence bucket", () => {
  let dir: string;
  let configPath: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "evidence-bucket-test-"));
    configPath = path.join(dir, "evidence-bucket.json");
    fs.writeFileSync(configPath, JSON.stringify({
      endpoint: "https://fake.invalid", bucket: "test-bucket", prefix: "ev", accessKeyId: "a", secretAccessKey: "b",
    }));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const make = (fake: ReturnType<typeof fakeVersionedBucket>) =>
    createEvidenceBucket({ configPath: () => configPath, clientFactory: () => fake.client });

  it("removes the copy and every older version, leaving other keys alone", async () => {
    const fake = fakeVersionedBucket();
    const bucket = make(fake);
    await bucket.put("co/file", Buffer.from("one"), "text/plain");
    await bucket.put("co/file", Buffer.from("two"), "text/plain");
    await bucket.put("co/file-other", Buffer.from("keep"), "text/plain");
    await bucket.deleteAllVersions("co/file");
    expect(fake.entries.filter((e) => e.key === "ev/co/file")).toEqual([]);
    expect(fake.entries.map((e) => e.key)).toEqual(["ev/co/file-other"]);
  });

  it("fails loudly when the delete is refused, so the caller keeps retrying", async () => {
    const fake = fakeVersionedBucket();
    const bucket = make(fake);
    await bucket.put("co/file", Buffer.from("x"), "text/plain");
    const denied = fakeVersionedBucket({ failDeletes: true });
    denied.entries.push({ key: "ev/co/file", versionId: "v1", marker: false });
    await expect(make(denied).deleteAllVersions("co/file")).rejects.toThrow("AccessDenied");
    expect(denied.entries).toHaveLength(1);
  });

  it("does not report success while a version is still present", async () => {
    const fake = fakeVersionedBucket({ keepVersionsAfterDelete: true });
    const bucket = make(fake);
    await bucket.put("co/file", Buffer.from("x"), "text/plain");
    await expect(bucket.deleteAllVersions("co/file")).rejects.toThrow("evidence_bucket_versions_still_present");
  });

  it("refuses to claim a delete when no bucket is configured", async () => {
    fs.rmSync(configPath);
    const bucket = make(fakeVersionedBucket());
    expect(bucket.isConfigured()).toBe(false);
    await expect(bucket.deleteAllVersions("co/file")).rejects.toThrow("evidence_bucket_not_configured");
  });

  const noop = {
    settleCopy: async () => true,
    copyOutlivedRecord: async () => undefined,
  };

  it("records the copy and its destination before uploading, and the outcome afterwards", async () => {
    const fake = fakeVersionedBucket();
    const order: string[] = [];
    await mirrorEvidenceCopy(make(fake), {
      objectKey: "co/file", body: Buffer.from("x"), contentType: "text/plain",
      registerCopy: async (d) => { order.push(`register:${d.prefix}:${fake.entries.length}`); return true; },
      settleCopy: async (outcome) => { order.push(`${outcome}:${fake.entries.length}`); return true; },
      copyOutlivedRecord: async () => { order.push("outlived"); },
    });
    expect(order).toEqual(["register:ev/:0", "landed:1"]);
  });

  it("uploads nothing when the record cannot be written (database down)", async () => {
    const fake = fakeVersionedBucket();
    await expect(mirrorEvidenceCopy(make(fake), {
      objectKey: "co/file", body: Buffer.from("x"), contentType: "text/plain",
      ...noop,
      registerCopy: async () => { throw new Error("db down"); },
    })).rejects.toThrow("db down");
    expect(fake.entries).toEqual([]);
  });

  it("uploads nothing when the attachment is already gone (registration refused)", async () => {
    const fake = fakeVersionedBucket();
    const settle = vi.fn(async () => true);
    await mirrorEvidenceCopy(make(fake), {
      objectKey: "co/file", body: Buffer.from("x"), contentType: "text/plain",
      ...noop, settleCopy: settle, registerCopy: async () => false,
    });
    expect(fake.entries).toEqual([]);
    expect(settle).not.toHaveBeenCalled();
  });

  it("does not upload to a destination other than the one recorded", async () => {
    const fake = fakeVersionedBucket();
    const bucket = make(fake);
    const recorded = bucket.destination()!;
    fs.writeFileSync(configPath, JSON.stringify({
      endpoint: "https://fake.invalid", bucket: "test-bucket", prefix: "changed", accessKeyId: "a", secretAccessKey: "b",
    }));
    fs.utimesSync(configPath, new Date(), new Date(Date.now() + 5000));
    expect(await bucket.put("co/file", Buffer.from("x"), "text/plain", recorded)).toBe("not_sent");
    expect(fake.entries).toEqual([]);
  });

  it("tolerates a failed settle: the record stays unsettled and cleanup waits out the grace", async () => {
    const fake = fakeVersionedBucket();
    const outlived = vi.fn(async () => undefined);
    await mirrorEvidenceCopy(make(fake), {
      objectKey: "co/file", body: Buffer.from("x"), contentType: "text/plain",
      registerCopy: async () => true, copyOutlivedRecord: outlived,
      settleCopy: async () => { throw new Error("db down"); },
    });
    expect(fake.entries).toHaveLength(1);
    expect(outlived).not.toHaveBeenCalled();
  });

  it("aborts an upload at its total deadline, even when the client ignores the abort, and reports it as failed", async () => {
    let signal: AbortSignal | undefined;
    const hanging = { send: (_c: unknown, opts?: { abortSignal?: AbortSignal }) => { signal = opts?.abortSignal; return new Promise(() => undefined); } } as unknown as EvidenceBucketClient;
    const bucket = createEvidenceBucket({ configPath: () => configPath, clientFactory: () => hanging, putDeadlineMs: 30 });
    expect(await bucket.put("co/file", Buffer.from("x"), "text/plain")).toBe("failed");
    expect(signal?.aborted).toBe(true);
  });

  it("reports a success that arrives after the deadline, so cleanup can still react", async () => {
    let resolveSend!: () => void;
    const slow = { send: () => new Promise((r) => { resolveSend = () => r({}); }) } as unknown as EvidenceBucketClient;
    const bucket = createEvidenceBucket({ configPath: () => configPath, clientFactory: () => slow, putDeadlineMs: 20 });
    const late = vi.fn();
    expect(await bucket.put("co/file", Buffer.from("x"), "text/plain", undefined, late)).toBe("failed");
    expect(late).not.toHaveBeenCalled();
    resolveSend();
    await new Promise((r) => setTimeout(r, 10));
    expect(late).toHaveBeenCalledTimes(1);
  });

  it("does not report a late landing for an upload that finished in time", async () => {
    const fake = fakeVersionedBucket();
    const late = vi.fn();
    expect(await make(fake).put("co/file", Buffer.from("x"), "text/plain", undefined, late)).toBe("landed");
    await new Promise((r) => setTimeout(r, 10));
    expect(late).not.toHaveBeenCalled();
  });

  it("retries recording a late landing while the database is down, then queues cleanup", async () => {
    let resolveSend!: () => void;
    const slow = { send: () => new Promise((r) => { resolveSend = () => r({}); }) } as unknown as EvidenceBucketClient;
    const bucket = createEvidenceBucket({ configPath: () => configPath, clientFactory: () => slow, putDeadlineMs: 10 });
    let calls = 0;
    const outlived = vi.fn(async () => undefined);
    await mirrorEvidenceCopy(bucket, {
      objectKey: "co/file", body: Buffer.from("x"), contentType: "text/plain",
      registerCopy: async () => true, lateRetryDelaysMs: [5, 5, 5],
      settleCopy: async (o) => { if (o === "failed") return true; if (++calls < 3) throw new Error("db down"); return false; },
      copyOutlivedRecord: outlived,
    });
    resolveSend();
    for (let i = 0; i < 100 && !outlived.mock.calls.length; i++) await new Promise((r) => setTimeout(r, 10));
    expect(calls).toBe(3);
    expect(outlived).toHaveBeenCalledTimes(1);
  });

  it("records a failed upload as failed (the object may still have landed)", async () => {
    const failing = { send: async () => { throw new Error("socket hang up"); } } as unknown as EvidenceBucketClient;
    const outcomes: string[] = [];
    await mirrorEvidenceCopy(createEvidenceBucket({ configPath: () => configPath, clientFactory: () => failing }), {
      objectKey: "co/file", body: Buffer.from("x"), contentType: "text/plain",
      registerCopy: async () => true, copyOutlivedRecord: async () => undefined,
      settleCopy: async (o) => { outcomes.push(o); return true; },
    });
    expect(outcomes).toEqual(["failed"]);
  });

  it("queues cleanup at the original destination when the upload settles after its record was dropped", async () => {
    const fake = fakeVersionedBucket();
    const outlived = vi.fn(async (_d: EvidenceDestination) => undefined);
    await mirrorEvidenceCopy(make(fake), {
      objectKey: "co/file", body: Buffer.from("x"), contentType: "text/plain",
      registerCopy: async () => true, settleCopy: async () => false, copyOutlivedRecord: outlived,
    });
    expect(outlived).toHaveBeenCalledWith({ endpoint: "https://fake.invalid", bucket: "test-bucket", prefix: "ev/" });
  });

  it("deletes at the destination the copy was made in after the config prefix changes", async () => {
    const fake = fakeVersionedBucket();
    const bucket = make(fake);
    await bucket.put("co/file", Buffer.from("x"), "text/plain");
    const original = bucket.deletionTarget();
    expect(original.kind).toBe("known");
    fs.writeFileSync(configPath, JSON.stringify({
      endpoint: "https://fake.invalid", bucket: "test-bucket", prefix: "moved", accessKeyId: "a", secretAccessKey: "b",
    }));
    fs.utimesSync(configPath, new Date(), new Date(Date.now() + 5000));
    await bucket.deleteAllVersions("co/file", undefined, (original as unknown as { destination: EvidenceDestination }).destination);
    expect(fake.entries).toEqual([]);
  });

  it("waits for the original config instead of deleting at a different endpoint", async () => {
    const fake = fakeVersionedBucket();
    const bucket = make(fake);
    await bucket.put("co/file", Buffer.from("x"), "text/plain");
    await expect(bucket.deleteAllVersions("co/file", undefined, { endpoint: "https://other.invalid", bucket: "test-bucket", prefix: "ev/" }))
      .rejects.toThrow("evidence_bucket_destination_unavailable");
    expect(fake.entries).toHaveLength(1);
  });

  it("remembers the destination through a config loss, and flags an unreadable config as unknown", () => {
    const bucket = make(fakeVersionedBucket());
    expect(bucket.deletionTarget().kind).toBe("known");
    fs.rmSync(configPath);
    expect(bucket.deletionTarget()).toMatchObject({ kind: "known", destination: { bucket: "test-bucket", prefix: "ev/" } });
    fs.writeFileSync(configPath, "{not json");
    expect(bucket.deletionTarget().kind).toBe("known");
    const fresh = make(fakeVersionedBucket());
    expect(fresh.deletionTarget().kind).toBe("unknown");
    fs.rmSync(configPath);
    expect(make(fakeVersionedBucket()).deletionTarget().kind).toBe("none");
  });
});
