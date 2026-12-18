import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import * as fs from "node:fs/promises";
import path from "node:path";
import type { SignedMessage } from "./protocol.js";

/** A message that was certainly never published; anything else after a send attempt is unknown. */
export class BrokerNotPublishedError extends Error {
  constructor(readonly code: string) { super(code); this.name = "BrokerNotPublishedError"; }
}

/** One side's view of the bidirectional channel. Messages are authenticated by the receiver. */
export interface BrokerChannel {
  send(message: SignedMessage): Promise<void>;
  /**
   * Returns pending inbound messages once each; unparseable entries are dropped.
   * The control side reads only its own grant's replies, so no coordinator,
   * in this process or another replica, can consume another grant's messages.
   */
  receive(grantId?: string): Promise<unknown[]>;
  /** Control side: drop a settled grant's reply box. */
  release?(grantId: string): Promise<void>;
}

const MAX_MESSAGE_BYTES = 256 * 1024;
const GRANT = /^[a-f0-9]{32}$/;

/**
 * D1(a′) spool. Requests go to `to-broker/`. Each grant's replies go to its
 * own `to-control/<grantId>/` box, chosen by the broker from the grant ID it
 * signs. A sender writes a fresh exclusive temporary file, syncs it, then
 * renames it into place, so a reader sees whole messages only. Names are
 * random; correlation uses verified content.
 */
export class SpoolChannel implements BrokerChannel {
  private constructor(private readonly root: string, private readonly side: "control" | "broker") {}

  static control(root: string) { return new SpoolChannel(root, "control"); }
  static broker(root: string) { return new SpoolChannel(root, "broker"); }

  #replyBox(grantId: unknown) {
    if (typeof grantId !== "string" || !GRANT.test(grantId)) throw new BrokerNotPublishedError("broker_spool_grant_invalid");
    return path.join(this.root, "to-control", grantId);
  }

  async send(message: SignedMessage) {
    const bytes = Buffer.from(JSON.stringify(message), "utf8");
    if (bytes.length > MAX_MESSAGE_BYTES) throw new BrokerNotPublishedError("broker_spool_message_too_large");
    let outbox = path.join(this.root, "to-broker");
    if (this.side === "broker") {
      outbox = this.#replyBox(message.envelope.grantId);
      await fs.mkdir(outbox, { recursive: true, mode: 0o700 }).catch(() => { throw new BrokerNotPublishedError("broker_spool_unavailable"); });
    }
    const name = randomBytes(16).toString("hex");
    const temporary = path.join(outbox, `.${name}.tmp`);
    let handle: fs.FileHandle;
    try { handle = await fs.open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600); } catch {
      throw new BrokerNotPublishedError("broker_spool_unavailable");
    }
    try { await handle.writeFile(bytes); await handle.sync(); } catch {
      await handle.close().catch(() => {}); await fs.rm(temporary, { force: true }).catch(() => {});
      throw new BrokerNotPublishedError("broker_spool_write_failed");
    }
    await handle.close();
    // From here a failure may still have published the message.
    await fs.rename(temporary, path.join(outbox, `${name}.msg`));
  }

  async receive(grantId?: string) {
    if (this.side === "control" && grantId === undefined) throw new Error("broker_spool_grant_required");
    const inbox = this.side === "control" ? this.#replyBox(grantId) : path.join(this.root, "to-broker");
    const entries = await fs.readdir(inbox, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    const messages: unknown[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || !/^[a-f0-9]{32}\.msg$/.test(entry.name)) continue;
      const file = path.join(inbox, entry.name);
      try {
        const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
        try {
          const stat = await handle.stat();
          if (stat.size <= MAX_MESSAGE_BYTES) messages.push(JSON.parse((await handle.readFile()).toString("utf8")));
        } finally { await handle.close(); }
      } catch { /* dropped: unauthenticated content has no effect */ }
      await fs.rm(file, { force: true });
    }
    return messages;
  }

  async release(grantId: string) { await fs.rm(this.#replyBox(grantId), { recursive: true, force: true }); }
}

/** In-process channel pair for the fake broker in tests and for local composition. Replies are boxed per grant, as in the spool. */
export function memoryChannelPair(): { control: BrokerChannel & { sent: SignedMessage[] }; broker: BrokerChannel & { sent: SignedMessage[] } } {
  const toBroker: unknown[] = [], toControl = new Map<string, unknown[]>();
  const controlSent: SignedMessage[] = [], brokerSent: SignedMessage[] = [];
  return {
    control: {
      sent: controlSent,
      async send(message) { controlSent.push(message); toBroker.push(structuredClone(message)); },
      async receive(grantId) {
        if (grantId !== undefined) return toControl.get(grantId)?.splice(0) ?? [];
        return [...toControl.values()].flatMap(box => box.splice(0));
      },
      async release(grantId) { toControl.delete(grantId); },
    },
    broker: {
      sent: brokerSent,
      async send(message) {
        brokerSent.push(message);
        const box = toControl.get(message.envelope.grantId) ?? [];
        box.push(structuredClone(message));
        toControl.set(message.envelope.grantId, box);
      },
      async receive() { return toBroker.splice(0); },
    },
  };
}
