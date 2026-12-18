import { constants } from "node:fs";
import * as fs from "node:fs/promises";
import path from "node:path";
import { GRANT_ID } from "../protocol.js";

export type JournalEvent = Record<string, unknown> & { event: string; at: number };
export type LedgerEntry = { grantId: string; companyId: string; events: JournalEvent[]; finished: boolean; quarantined: boolean };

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
  quarantine(grantId: string, evidence: { reason: string; bytes: number; containerId: string | null }): Promise<void>;
  quarantineUsage(): Promise<{ operations: number; bytes: number }>;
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

  async quarantine(grantId: string, evidence: { reason: string; bytes: number; containerId: string | null }) {
    assertGrant(grantId);
    await exclusive(path.join(this.root, "quarantine", grantId), JSON.stringify(evidence));
  }

  async quarantineUsage() {
    let operations = 0, bytes = 0;
    for (const name of await fs.readdir(path.join(this.root, "quarantine"))) {
      operations++;
      bytes += Number(JSON.parse(await fs.readFile(path.join(this.root, "quarantine", name), "utf8")).bytes) || 0;
    }
    return { operations, bytes };
  }

  async finish(grantId: string) { assertGrant(grantId); await exclusive(path.join(this.root, "finished", grantId), ""); }

  async unfinished() {
    const entries: LedgerEntry[] = [];
    const finished = new Set(await fs.readdir(path.join(this.root, "finished")));
    const quarantined = new Set(await fs.readdir(path.join(this.root, "quarantine")));
    for (const grantId of await fs.readdir(path.join(this.root, "grants"))) {
      if (!GRANT_ID.test(grantId) || finished.has(grantId)) continue;
      const { companyId } = JSON.parse(await fs.readFile(path.join(this.root, "grants", grantId), "utf8"));
      const text = await fs.readFile(path.join(this.root, "journal", `${grantId}.jsonl`), "utf8").catch(() => "");
      const events = text.split("\n").filter(Boolean).flatMap(line => { try { return [JSON.parse(line) as JournalEvent]; } catch { return []; } });
      entries.push({ grantId, companyId, events, finished: false, quarantined: quarantined.has(grantId) });
    }
    return entries;
  }
}
