import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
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

  it("records the copy and its destination before uploading, and settles it afterwards", async () => {
    const fake = fakeVersionedBucket();
    const order: string[] = [];
    await mirrorEvidenceCopy(make(fake), {
      objectKey: "co/file", body: Buffer.from("x"), contentType: "text/plain",
      registerCopy: async (d) => { order.push(`register:${d.prefix}:${fake.entries.length}`); },
      markPresent: async () => { order.push(`present:${fake.entries.length}`); },
    });
    expect(order).toEqual(["register:ev/:0", "present:1"]);
  });

  it("uploads nothing when the record cannot be written (database down)", async () => {
    const fake = fakeVersionedBucket();
    await expect(mirrorEvidenceCopy(make(fake), {
      objectKey: "co/file", body: Buffer.from("x"), contentType: "text/plain",
      registerCopy: async () => { throw new Error("db down"); },
      markPresent: async () => undefined,
    })).rejects.toThrow("db down");
    expect(fake.entries).toEqual([]);
  });

  it("does not upload to a destination other than the one recorded", async () => {
    const fake = fakeVersionedBucket();
    const bucket = make(fake);
    const recorded = bucket.destination()!;
    fs.writeFileSync(configPath, JSON.stringify({
      endpoint: "https://fake.invalid", bucket: "test-bucket", prefix: "changed", accessKeyId: "a", secretAccessKey: "b",
    }));
    fs.utimesSync(configPath, new Date(), new Date(Date.now() + 5000));
    expect(await bucket.put("co/file", Buffer.from("x"), "text/plain", recorded)).toBe(false);
    expect(fake.entries).toEqual([]);
  });

  it("tolerates a failed settle: the reconciler closes the record later", async () => {
    const fake = fakeVersionedBucket();
    await mirrorEvidenceCopy(make(fake), {
      objectKey: "co/file", body: Buffer.from("x"), contentType: "text/plain",
      registerCopy: async () => undefined,
      markPresent: async () => { throw new Error("db down"); },
    });
    expect(fake.entries).toHaveLength(1);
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
