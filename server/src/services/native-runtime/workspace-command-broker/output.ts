import { createHash } from "node:crypto";
import { BROKER_BOUNDS } from "./policy.js";

export type BoundedOutput = { output: string; truncated: boolean; outputSha256: string; byteLength: number };

/**
 * stdout and stderr share one byte budget. Bytes beyond it are never held:
 * the capture keeps at most `limit` raw bytes, then the decoded, sanitized
 * text is bounded again after UTF-8 encoding (replacement characters can grow it).
 */
export class OutputCapture {
  #chunks: Buffer[] = [];
  #held = 0;
  #truncated = false;
  constructor(private readonly limit = BROKER_BOUNDS.outputBytes) {}

  push(chunk: Buffer) {
    const room = this.limit - this.#held;
    if (chunk.length > room) this.#truncated = true;
    if (room <= 0) return;
    const kept = chunk.subarray(0, room);
    this.#chunks.push(Buffer.from(kept));
    this.#held += kept.length;
  }

  get heldBytes() { return this.#held; }

  finish(): BoundedOutput { return boundOutput(Buffer.concat(this.#chunks), this.limit, this.#truncated); }
}

/** Lossy UTF-8, control characters other than \n and \t removed, bounded after encoding. */
export function boundOutput(raw: Buffer, limit = BROKER_BOUNDS.outputBytes, alreadyTruncated = false): BoundedOutput {
  let text = new TextDecoder("utf-8", { fatal: false }).decode(raw.subarray(0, limit))
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/gu, "");
  let truncated = alreadyTruncated || raw.length > limit;
  let encoded = Buffer.from(text, "utf8");
  if (encoded.length > limit) {
    truncated = true;
    let end = limit;
    while (end > 0 && (encoded[end] & 0xc0) === 0x80) end--;
    text = encoded.subarray(0, end).toString("utf8");
    encoded = Buffer.from(text, "utf8");
  }
  return { output: text, truncated, outputSha256: createHash("sha256").update(encoded).digest("hex"), byteLength: encoded.length };
}
