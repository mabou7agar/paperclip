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

/** Total time one upload may take, retries included. Must stay well below the cleanup grace (10 minutes). */
export const EVIDENCE_PUT_DEADLINE_MS = 2 * 60_000;
const LATE_LANDING_RETRY_MS = [1_000, 5_000, 30_000, 120_000, 300_000];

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
   * Uploads one copy, bounded by a total deadline that covers SDK retries (the request is aborted
   * when it passes). "not_sent": nothing was sent (no config, or it no longer points at `expected`).
   * "failed" is ambiguous: the object may still have landed, so cleanup must treat it as possible.
   * `onLateLanding` fires if the request succeeds after the deadline already reported "failed"
   * (a client that ignores the abort).
   */
  put(objectKey: string, body: Buffer, contentType: string, expected?: EvidenceDestination, onLateLanding?: () => void): Promise<PutOutcome>;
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

    async put(objectKey, body, contentType, expected, onLateLanding) {
      const t = target();
      if (!t) return "not_sent";
      if (expected && (expected.endpoint !== t.endpoint || expected.bucket !== t.bucket || expected.prefix !== t.prefix)) return "not_sent";
      const controller = new AbortController();
      let timer: NodeJS.Timeout | undefined;
      try {
        // The deadline holds even if the client ignores the abort signal: the race settles the
        // outcome as "failed" (ambiguous) and cleanup then repeats the delete after a grace period.
        const deadline = new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            controller.abort();
            reject(new Error("evidence_bucket_put_deadline"));
          }, putDeadlineMs);
        });
        const send = t.client.send(new PutObjectCommand({
          Bucket: t.bucket,
          Key: `${t.prefix}${objectKey}`,
          Body: body,
          ContentType: contentType,
        }), { abortSignal: controller.signal });
        let pastDeadline = false;
        send.then(() => {
          if (!pastDeadline) return;
          try { onLateLanding?.(); } catch (err) {
            logger.warn({ objectKey, reason: err instanceof Error ? err.message : String(err) }, "evidence late-landing handler failed");
          }
        }, () => undefined);
        deadline.catch(() => { pastDeadline = true; });
        await Promise.race([send, deadline]);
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
 * false otherwise, and nothing is uploaded). The outcome is recorded after the upload, even
 * if the attachment was deleted meanwhile; if the record is gone by then, `copyOutlivedRecord`
 * queues a delete at the original destination.
 */
export async function mirrorEvidenceCopy(bucket: EvidenceBucket, input: {
  objectKey: string;
  body: Buffer;
  contentType: string;
  /** Records the copy under a lock on its attachment's asset row. False: the attachment is gone. */
  registerCopy: (destination: EvidenceDestination) => Promise<boolean>;
  /** Records how the upload ended. False: no record exists any more. */
  settleCopy: (outcome: "landed" | "failed") => Promise<boolean>;
  /** The record was dropped before the upload settled: queue a delete at `destination` unless an asset owns the key. */
  copyOutlivedRecord: (destination: EvidenceDestination) => Promise<void>;
  /** Waits between attempts to record a late landing when the database is unavailable. */
  lateRetryDelaysMs?: number[];
}): Promise<void> {
  const destination = bucket.destination();
  if (!destination) return;
  if (!(await input.registerCopy(destination))) return;
  // A client that ignores the abort can still succeed after the deadline reported "failed":
  // record that, or queue cleanup at the original destination if the record is already gone.
  const onLateLanding = () => {
    const delays = input.lateRetryDelaysMs ?? LATE_LANDING_RETRY_MS;
    void (async () => {
      for (let attempt = 0; ; attempt++) {
        try {
          if (!(await input.settleCopy("landed"))) await input.copyOutlivedRecord(destination);
          return;
        } catch (err) {
          if (attempt >= delays.length) {
            // Nothing durable can be written while the database is down; this is the one case an
            // operator has to look for (see the object key).
            logger.error({ objectKey: input.objectKey, reason: err instanceof Error ? err.message : String(err) },
              "could not record a late evidence upload; the copy may remain in the bucket");
            return;
          }
          await new Promise((r) => setTimeout(r, delays[attempt]));
        }
      }
    })();
  };
  const outcome = await bucket.put(input.objectKey, input.body, input.contentType, destination, onLateLanding);
  if (outcome === "not_sent") return;
  let recorded = false;
  try {
    recorded = await input.settleCopy(outcome);
  } catch (err) {
    // The record stays unsettled; cleanup then waits out the grace period before it closes it.
    logger.warn({ objectKey: input.objectKey, reason: err instanceof Error ? err.message : String(err) },
      "could not record the evidence upload outcome");
    return;
  }
  if (!recorded) await input.copyOutlivedRecord(destination);
}
