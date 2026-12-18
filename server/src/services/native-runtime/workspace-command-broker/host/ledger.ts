import { constants } from "node:fs";
import * as fs from "node:fs/promises";
import path from "node:path";
import { GRANT_ID } from "../protocol.js";

export type JournalEvent = Record<string, unknown> & { event: string; at: number };
/**
 * `damaged` means the history cannot be trusted: the journal or grant record
 * was unreadable, a line did not parse, or the last write was cut short. A
 * damaged history is never read as "never created".
 */
export type LedgerEntry = { grantId: string; companyId: string | null; events: JournalEvent[]; finished: boolean; quarantined: boolean; damaged: boolean };
export type QuarantineEvidence = { reason: string; containerId: string | null; blocksHost: boolean };

/**
 * Root-owned broker ledger. Grant reservation and start-token use are
 * exclusive file creations, so a replayed grant or token cannot pass twice,
 * even across a broker restart. The journal records intent before each
 * external effect and the owned ID on acknowledgement.
 */
export interface BrokerLedger {
  reserve(grantId: string, companyId: string): Promise<boolean>;
  consumeToken(grantId: string, tokenId: string): Promise<boolean>;
  journal(grantId: string, event: Omit<JournalEvent, "at">, at: number): Promise<void>;
  /** Retains evidence; `blocksHost` marks unknown command liveness, which refuses all new admissions until cleared. */
  quarantine(grantId: string, evidence: QuarantineEvidence): Promise<void>;
  quarantineUsage(): Promise<{ operations: number; bytes: number; blocking: number }>;
  finish(grantId: string): Promise<void>;
  unfinished(): Promise<LedgerEntry[]>;
}

const assertGrant = (grantId: string) => { if (!GRANT_ID.test(grantId)) throw new Error("broker_grant_id_invalid"); };
const exclusive = async (file: string, body: string) => {
  try {
    const handle = await fs.open(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try { await handle.writeFile(body); await handle.sync(); } finally { await handle.close(); }
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
};

export class FileBrokerLedger implements BrokerLedger {
  constructor(private readonly root: string) {}

  static async open(root: string) {
    for (const directory of ["grants", "tokens", "journal", "quarantine", "finished"]) await fs.mkdir(path.join(root, directory), { recursive: true, mode: 0o700 });
    return new FileBrokerLedger(root);
  }

  async reserve(grantId: string, companyId: string) {
    assertGrant(grantId);
    return exclusive(path.join(this.root, "grants", grantId), JSON.stringify({ companyId }));
  }

  async consumeToken(grantId: string, tokenId: string) {
    assertGrant(grantId);
    if (!/^[a-f0-9]{32}$/.test(tokenId)) return false;
    // One token per grant: the file is named by grant, and holds the token used.
    return exclusive(path.join(this.root, "tokens", grantId), tokenId);
  }

  async journal(grantId: string, event: Omit<JournalEvent, "at">, at: number) {
    assertGrant(grantId);
    const handle = await fs.open(path.join(this.root, "journal", `${grantId}.jsonl`), constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW, 0o600);
    try { await handle.write(`${JSON.stringify({ ...event, at })}\n`); await handle.sync(); } finally { await handle.close(); }
  }

  async quarantine(grantId: string, evidence: QuarantineEvidence) {
    assertGrant(grantId);
    // Evidence is the retained journal plus this record; count what is actually kept.
    const journalBytes = await fs.stat(path.join(this.root, "journal", `${grantId}.jsonl`)).then(stat => stat.size, () => 0);
    const record = JSON.stringify({ ...evidence, bytes: journalBytes });
    await exclusive(path.join(this.root, "quarantine", grantId), JSON.stringify({ ...evidence, bytes: journalBytes + Buffer.byteLength(record) }));
  }

  async quarantineUsage() {
    let operations = 0, bytes = 0, blocking = 0;
    for (const name of await fs.readdir(path.join(this.root, "quarantine"))) {
      operations++;
      // An unreadable record counts as blocking: its liveness evidence is unknown.
      const record = await fs.readFile(path.join(this.root, "quarantine", name), "utf8").then(text => JSON.parse(text) as Record<string, unknown>, () => null);
      bytes += Number(record?.bytes) || 0;
      if (!record || record.blocksHost !== false) blocking++;
    }
    return { operations, bytes, blocking };
  }

  async finish(grantId: string) { assertGrant(grantId); await exclusive(path.join(this.root, "finished", grantId), ""); }

  async unfinished() {
    const entries: LedgerEntry[] = [];
    const finished = new Set(await fs.readdir(path.join(this.root, "finished")));
    const quarantined = new Set(await fs.readdir(path.join(this.root, "quarantine")));
    for (const grantId of await fs.readdir(path.join(this.root, "grants"))) {
      if (!GRANT_ID.test(grantId) || finished.has(grantId)) continue;
      let damaged = false;
      const companyId = await fs.readFile(path.join(this.root, "grants", grantId), "utf8")
        .then(text => String(JSON.parse(text).companyId), () => { damaged = true; return null; });
      // Only a missing journal means nothing was journaled; any other read failure is damage.
      const text = await fs.readFile(path.join(this.root, "journal", `${grantId}.jsonl`), "utf8").catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") damaged = true;
        return "";
      });
      if (text && !text.endsWith("\n")) damaged = true;
      const events: JournalEvent[] = [];
      for (const line of text.split("\n").filter(Boolean)) {
        try {
          const event = JSON.parse(line) as JournalEvent;
          if (!event || typeof event.event !== "string") throw new Error("event");
          events.push(event);
        } catch { damaged = true; }
      }
      entries.push({ grantId, companyId, events, finished: false, quarantined: quarantined.has(grantId), damaged });
    }
    return entries;
  }
}
