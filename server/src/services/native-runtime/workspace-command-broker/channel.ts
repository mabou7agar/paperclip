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
  /** Returns pending inbound messages once each; unparseable entries are dropped. */
  receive(): Promise<unknown[]>;
}

const MAX_MESSAGE_BYTES = 256 * 1024;

/**
 * D1(a′) spool. Each direction has its own directory. A sender writes a fresh
 * exclusive temporary file, syncs it, then renames it into place, so a reader
 * sees whole messages only. Names are random; correlation uses verified content.
 */
export class SpoolChannel implements BrokerChannel {
  constructor(private readonly outbox: string, private readonly inbox: string) {}

  static control(root: string) { return new SpoolChannel(path.join(root, "to-broker"), path.join(root, "to-control")); }
  static broker(root: string) { return new SpoolChannel(path.join(root, "to-control"), path.join(root, "to-broker")); }

  async send(message: SignedMessage) {
    const bytes = Buffer.from(JSON.stringify(message), "utf8");
    if (bytes.length > MAX_MESSAGE_BYTES) throw new BrokerNotPublishedError("broker_spool_message_too_large");
    const name = randomBytes(16).toString("hex");
    const temporary = path.join(this.outbox, `.${name}.tmp`);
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
    await fs.rename(temporary, path.join(this.outbox, `${name}.msg`));
  }

  async receive() {
    const messages: unknown[] = [];
    for (const entry of await fs.readdir(this.inbox, { withFileTypes: true })) {
      if (!entry.isFile() || !/^[a-f0-9]{32}\.msg$/.test(entry.name)) continue;
      const file = path.join(this.inbox, entry.name);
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
}

/** In-process channel pair for the fake broker in tests and for local composition. */
export function memoryChannelPair(): { control: BrokerChannel & { sent: SignedMessage[] }; broker: BrokerChannel & { sent: SignedMessage[] } } {
  const toBroker: unknown[] = [], toControl: unknown[] = [];
  const side = (outbox: unknown[], inbox: unknown[]) => {
    const sent: SignedMessage[] = [];
    return {
      sent,
      async send(message: SignedMessage) { sent.push(message); outbox.push(structuredClone(message)); },
      async receive() { return inbox.splice(0); },
    };
  };
  return { control: side(toBroker, toControl), broker: side(toControl, toBroker) };
}
