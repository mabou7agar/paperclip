import { readFileSync, statSync } from "node:fs";
import nodePath from "node:path";
import type { Readable } from "node:stream";
import {
  DeleteObjectCommand,
  GetObjectCommand,
  ListObjectVersionsCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { resolveDefaultSecretsKeyFilePath } from "../home-paths.js";
import { logger } from "../middleware/logger.js";

// Evidence bucket mirror: when <instance>/secrets/evidence-bucket.json (or
// PAPERCLIP_EVIDENCE_BUCKET_CONFIG) names an S3-compatible bucket such as
// DigitalOcean Spaces, every new issue attachment is also copied there, and
// evidence links serve from the bucket first. Paperclip's own storage is
// unchanged. The file holds the credentials, so it lives with the other
// server secrets and is re-read when it changes.
//
// This module owns every call to that bucket: copy, read and delete.
type Target = { client: EvidenceBucketClient; endpoint: string; bucket: string; prefix: string };
/** Where a copy was made. Holds no credentials; stored with queued deletions. */
export type EvidenceDestination = { endpoint: string; bucket: string; prefix: string };
export type EvidenceBucketClient = Pick<S3Client, "send">;
export type PutOutcome = "landed" | "failed" | "not_sent";

/** Total time one upload may take, retries included, before it is aborted. */
export const EVIDENCE_PUT_DEADLINE_MS = 2 * 60_000;

export type EvidenceBucket = {
  isConfigured(): boolean;
  /**
   * What a deletion must queue now: the current destination, else the last one this
   * process saw, else "unknown" when the config file exists but cannot be read, else
   * "none" (never configured, so no copy was ever made).
   */
  deletionTarget(): { kind: "none" } | { kind: "unknown" } | { kind: "known"; destination: EvidenceDestination };
  /** The destination a new copy would be written to, or null when no bucket is configured. */
  destination(): EvidenceDestination | null;
  /**
   * Uploads one copy. The request is aborted at a total deadline (SDK retries included), but the
   * outcome is only reported when the request itself ends: "landed" when it resolves, "failed"
   * when it rejects (ambiguous: it may still have landed). A client that ignores the abort and
   * never ends leaves the outcome unreported, and cleanup then never closes the record on time
   * alone. "not_sent": nothing was sent (no config, or it no longer points at `expected`).
   */
  put(objectKey: string, body: Buffer, contentType: string, expected?: EvidenceDestination): Promise<PutOutcome>;
  open(objectKey: string, range?: { start: number; end: number }): Promise<
    { stream: Readable; contentType?: string; contentLength?: number } | null
  >;
  /** Removes the copy and every older version. Throws if the copy cannot be proven gone. */
  deleteAllVersions(objectKey: string, signal?: AbortSignal, destination?: EvidenceDestination | null): Promise<void>;
};

export function evidenceBucketConfigPath(): string {
  return process.env.PAPERCLIP_EVIDENCE_BUCKET_CONFIG?.trim()
    || nodePath.join(nodePath.dirname(resolveDefaultSecretsKeyFilePath()), "evidence-bucket.json");
}

export function createEvidenceBucket(options: {
  configPath?: () => string;
  /** Tests inject a fake client; production builds one from the config file. */
  clientFactory?: (config: { endpoint: string; region: string; forcePathStyle: boolean; accessKeyId: string; secretAccessKey: string }) => EvidenceBucketClient;
  putDeadlineMs?: number;
} = {}): EvidenceBucket {
  const putDeadlineMs = options.putDeadlineMs ?? EVIDENCE_PUT_DEADLINE_MS;
  const configPath = options.configPath ?? evidenceBucketConfigPath;
  const makeClient = options.clientFactory ?? ((c) => new S3Client({
    endpoint: c.endpoint,
    region: c.region,
    forcePathStyle: c.forcePathStyle,
    credentials: { accessKeyId: c.accessKeyId, secretAccessKey: c.secretAccessKey },
    requestChecksumCalculation: "WHEN_REQUIRED",
  }));
  let lastKnown: EvidenceDestination | null = null;
  let configFileExists = false;
  let cache: { file: string; mtimeMs: number; target: Target | null } | null = null;

  function target() {
    const file = configPath();
    let mtimeMs: number;
    try {
      mtimeMs = statSync(file).mtimeMs;
      configFileExists = true;
    } catch {
      configFileExists = false;
      cache = null;
      return null;
    }
    if (cache && cache.file === file && cache.mtimeMs === mtimeMs) return cache.target;
    let result: NonNullable<typeof cache>["target"] = null;
    try {
      const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
      const text = (key: string) => (typeof raw[key] === "string" ? (raw[key] as string).trim() : "");
      const endpoint = text("endpoint");
      const name = text("bucket");
      const accessKeyId = text("accessKeyId");
      const secretAccessKey = text("secretAccessKey");
      if (endpoint && name && accessKeyId && secretAccessKey) {
        const prefix = text("prefix").replace(/^\/+/, "");
        result = {
          endpoint,
          bucket: name,
          prefix: prefix && !prefix.endsWith("/") ? `${prefix}/` : prefix,
          client: makeClient({
            endpoint,
            region: text("region") || "us-east-1",
            forcePathStyle: raw.forcePathStyle === true,
            accessKeyId,
            secretAccessKey,
          }),
        };
      } else {
        logger.warn({ file }, "evidence bucket config is incomplete; evidence is not mirrored");
      }
    } catch (err) {
      logger.warn(
        { file, reason: err instanceof Error ? err.message : String(err) },
        "evidence bucket config is unreadable; evidence is not mirrored",
      );
    }
    cache = { file, mtimeMs, target: result };
    if (result) lastKnown = { endpoint: result.endpoint, bucket: result.bucket, prefix: result.prefix };
    return result;
  }

  return {
    isConfigured: () => target() !== null,

    deletionTarget() {
      const t = target();
      if (t) return { kind: "known", destination: { endpoint: t.endpoint, bucket: t.bucket, prefix: t.prefix } };
      if (lastKnown) return { kind: "known", destination: lastKnown };
      return configFileExists ? { kind: "unknown" } : { kind: "none" };
    },

    destination() {
      const t = target();
      return t ? { endpoint: t.endpoint, bucket: t.bucket, prefix: t.prefix } : null;
    },

    async put(objectKey, body, contentType, expected) {
      const t = target();
      if (!t) return "not_sent";
      if (expected && (expected.endpoint !== t.endpoint || expected.bucket !== t.bucket || expected.prefix !== t.prefix)) return "not_sent";
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), putDeadlineMs);
      try {
        await t.client.send(new PutObjectCommand({
          Bucket: t.bucket,
          Key: `${t.prefix}${objectKey}`,
          Body: body,
          ContentType: contentType,
        }), { abortSignal: controller.signal });
        return "landed";
      } catch (err) {
        logger.warn(
          { objectKey, reason: err instanceof Error ? err.message : String(err) },
          "failed to mirror evidence to the bucket",
        );
        return "failed";
      } finally {
        clearTimeout(timer);
      }
    },

    async open(objectKey, range) {
      const source = target();
      if (!source) return null;
      try {
        const result = await source.client.send(new GetObjectCommand({
          Bucket: source.bucket,
          Key: `${source.prefix}${objectKey}`,
          ...(range ? { Range: `bytes=${range.start}-${range.end}` } : {}),
        }));
        if (!result.Body) return null;
        return {
          stream: result.Body as Readable,
          contentType: result.ContentType,
          contentLength: result.ContentLength,
        };
      } catch (err) {
        const status = (err as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode;
        if (status !== 404) {
          logger.warn(
            { objectKey, reason: err instanceof Error ? err.message : String(err) },
            "evidence bucket read failed; serving from Paperclip storage",
          );
        }
        return null;
      }
    },

    async deleteAllVersions(objectKey, signal, destination) {
      const t = target();
      if (!t) throw new Error("evidence_bucket_not_configured");
      // Delete where the copy was made, not where the config points now. A different
      // endpoint is a different service: wait for the original config instead of guessing.
      if (destination && destination.endpoint !== t.endpoint) throw new Error("evidence_bucket_destination_unavailable");
      const bucketName = destination?.bucket ?? t.bucket;
      const Key = `${destination?.prefix ?? t.prefix}${objectKey}`;
      const abortSignal = signal;
      // Versions and delete markers of exactly this key (the prefix listing also returns longer keys).
      const listExact = async () => {
        const found: string[] = [];
        let keyMarker: string | undefined;
        let versionMarker: string | undefined;
        for (;;) {
          signal?.throwIfAborted();
          const page = await t.client.send(new ListObjectVersionsCommand({
            Bucket: bucketName,
            Prefix: Key,
            KeyMarker: keyMarker,
            VersionIdMarker: versionMarker,
          }), { abortSignal });
          for (const v of [...(page.Versions ?? []), ...(page.DeleteMarkers ?? [])]) {
            if (v.Key === Key && v.VersionId) found.push(v.VersionId);
          }
          if (!page.IsTruncated) return found;
          keyMarker = page.NextKeyMarker;
          versionMarker = page.NextVersionIdMarker;
        }
      };
      for (const VersionId of await listExact()) {
        signal?.throwIfAborted();
        await t.client.send(new DeleteObjectCommand({ Bucket: bucketName, Key, VersionId }), { abortSignal });
      }
      // Unversioned buckets list their object as version "null", so no plain delete is
      // needed; on a versioned bucket a plain delete would only add a new delete marker.
      if ((await listExact()).length > 0) throw new Error("evidence_bucket_versions_still_present");
    },
  };
}

let shared: EvidenceBucket | null = null;
export function getEvidenceBucket(): EvidenceBucket {
  return (shared ??= createEvidenceBucket());
}

/**
 * Copies an attachment to the bucket. A durable record of the copy and its destination is
 * written BEFORE the upload, and only while the attachment still exists (registerCopy returns
 * false otherwise, and nothing is uploaded). The outcome is recorded when the request ends.
 * If it cannot be recorded, or the request never ends, the record stays unsettled and cleanup
 * keeps rechecking the destination instead of closing it.
 */
export async function mirrorEvidenceCopy(bucket: EvidenceBucket, input: {
  objectKey: string;
  body: Buffer;
  contentType: string;
  /** Records the copy under a lock on its attachment's asset row. False: the attachment is gone. */
  registerCopy: (destination: EvidenceDestination) => Promise<boolean>;
  /** Records how the upload ended. */
  settleCopy: (outcome: "landed" | "failed") => Promise<boolean>;
}): Promise<void> {
  const destination = bucket.destination();
  if (!destination) return;
  if (!(await input.registerCopy(destination))) return;
  const outcome = await bucket.put(input.objectKey, input.body, input.contentType, destination);
  try {
    // Nothing sent is settled as failed, so the record is never left unsettled for good.
    await input.settleCopy(outcome === "landed" ? "landed" : "failed");
  } catch (err) {
    logger.warn({ objectKey: input.objectKey, reason: err instanceof Error ? err.message : String(err) },
      "could not record the evidence upload outcome; cleanup keeps rechecking the destination");
  }
}
