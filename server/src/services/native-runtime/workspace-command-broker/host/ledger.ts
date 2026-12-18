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
    await exclusive(path.join(this.root, "quarantine", grantId), JSON.stringify(evidence));
  }

  async quarantineUsage() {
    let operations = 0, bytes = 0, blocking = 0;
    for (const name of await fs.readdir(path.join(this.root, "quarantine"))) {
      operations++;
      // Count what is retained now: the record plus the journal, which may have grown since.
      let record: Record<string, unknown> | null = null, size = 0;
      try {
        const text = await fs.readFile(path.join(this.root, "quarantine", name), "utf8");
        size = Buffer.byteLength(text);
        record = JSON.parse(text) as Record<string, unknown>;
      } catch { record = null; }
      size += await fs.stat(path.join(this.root, "journal", `${name}.jsonl`)).then(stat => stat.size, () => 0);
      bytes += size;
      // An unreadable record counts as blocking: its liveness evidence is unknown.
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
      // Each grant is read in isolation: any failure marks only that grant damaged.
      try { entries.push(await this.#readEntry(grantId, quarantined.has(grantId))); } catch {
        entries.push({ grantId, companyId: null, events: [], finished: false, quarantined: quarantined.has(grantId), damaged: true });
      }
    }
    return entries;
  }

  async #readEntry(grantId: string, quarantined: boolean): Promise<LedgerEntry> {
    let damaged = false, companyId: string | null = null;
    try {
      const record = JSON.parse(await fs.readFile(path.join(this.root, "grants", grantId), "utf8")) as { companyId?: unknown };
      if (typeof record?.companyId !== "string") throw new Error("grant_record");
      companyId = record.companyId;
    } catch { damaged = true; }
    // Only a missing journal means nothing was journaled. An unreadable or empty
    // existing file, or a cut-short last write, is damage.
    let text: string | null = null;
    try { text = await fs.readFile(path.join(this.root, "journal", `${grantId}.jsonl`), "utf8"); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") damaged = true;
    }
    if (text !== null && (text.length === 0 || !text.endsWith("\n"))) damaged = true;
    const events: JournalEvent[] = [];
    for (const line of (text ?? "").split("\n").filter(Boolean)) {
      try {
        const event = JSON.parse(line) as JournalEvent;
        if (!event || typeof event.event !== "string") throw new Error("event");
        events.push(event);
      } catch { damaged = true; }
    }
    if (!lifecycleConsistent(events)) damaged = true;
    return { grantId, companyId, events, finished: false, quarantined, damaged };
  }
}

const LIFECYCLE_EVENTS = new Set(["intent_create", "create_refused", "created", "not_started", "intent_start", "started", "stop", "wait_failed",
  "exited", "intent_remove", "teardown", "result_sent", "rejected", "restart_never_created", "handler_failed"]);
const NO_CREATE_EVENTS = new Set(["rejected", "handler_failed", "restart_never_created", "result_sent"]);

/**
 * A history is consistent only if every event is known and the effects come
 * in order: anything touching a container follows a create intent, and a
 * start follows a recorded create. Anything else is treated as damage.
 */
export function lifecycleConsistent(events: JournalEvent[]) {
  let intended = false, created = false;
  for (const { event } of events) {
    if (!LIFECYCLE_EVENTS.has(event)) return false;
    if (event === "intent_create") { intended = true; continue; }
    if (NO_CREATE_EVENTS.has(event)) continue;
    if (!intended) return false;
    if (event === "created") { created = true; continue; }
    if (["intent_start", "started", "stop", "wait_failed", "exited", "intent_remove", "teardown", "not_started"].includes(event) && !created) return false;
  }
  return true;
}
