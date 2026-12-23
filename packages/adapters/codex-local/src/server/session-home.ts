import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { managedAiSessionIdentityCompatible } from "@paperclipai/adapter-utils/managed-ai-session-fingerprint";

const MAX_LEGACY_HOMES = 128;
// Qualified with Codex CLI 0.167.0, whose index owns the immutable rollout path.
// Unknown native formats require qualification; do not guess or fresh-retry.
const CODEX_NATIVE_INDEX_FILE = "state_5.sqlite";
const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

export class CodexSessionHomeError extends Error {
  constructor(readonly code: string) { super(code); }
}

export interface CodexSessionHomeInput {
  defaultHome: string;
  identity: string;
  roots: readonly string[];
  sessionId?: string;
  saved: Record<string, unknown>;
  credentialIdentity: string;
  tokenCredentialIdentity?: string;
  /** The control plane retained this session after its compatibility checks. */
  allowCompatibleRebind?: boolean;
}

async function directory(candidate: string, root: string): Promise<string | null> {
  try {
    for (const ancestor of [root, path.dirname(root), path.resolve(root, "../..")]) {
      if ((await fs.lstat(ancestor)).isSymbolicLink()) return null;
    }
    const stat = await fs.lstat(candidate);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return null;
    const [real, parent] = await Promise.all([fs.realpath(candidate), fs.realpath(root)]);
    return path.dirname(real) === parent ? real : null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** Inspect only the selected native index row and its bounded identity header.
 * Never rewrite an index, copy credentials, or read provider conversation items. */
async function ownsThread(home: string, threadId: string, strict = false): Promise<boolean> {
  const sqlite = path.join(home, CODEX_NATIVE_INDEX_FILE);
  if ((await fs.readdir(home)).some(name => /^state_\d+\.sqlite$/.test(name) && name !== CODEX_NATIVE_INDEX_FILE)) {
    throw new CodexSessionHomeError("codex_session_index_schema_unsupported");
  }
  try {
    const stat = await fs.lstat(sqlite);
    if (!stat.isFile() || stat.isSymbolicLink()) return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return false;
    }
    throw error;
  }
  let db: DatabaseSync | undefined;
  let row: Record<string, unknown> | undefined;
  try {
    db = new DatabaseSync(sqlite, { readOnly: true, allowExtension: false });
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA busy_timeout=250");
    const schema = db.prepare("SELECT type, sql FROM sqlite_schema WHERE name = 'threads'").get();
    if (schema?.type !== "table" || typeof schema.sql !== "string" || /CREATE\s+VIRTUAL/i.test(schema.sql)) return false;
    if (!db.prepare("PRAGMA table_info(threads)").all().some(column => column.name === "id" && column.pk === 1)) return false;
    row = db.prepare("SELECT id, rollout_path FROM threads WHERE id = ?").get(threadId);
  } catch (error) {
    // Only qualified structural failures establish unusable evidence. Busy,
    // locked, descriptor/resource and I/O failures retain normal recovery.
    const sqliteCode = (error as { errcode?: number }).errcode;
    if (sqliteCode === undefined || ![1, 11, 17, 26].includes(sqliteCode & 0xff)) throw error;
    // No selected row was established. A corrupt unrelated sibling cannot
    // hide a valid retained home. Matched-row proof failures below still stop.
    if (strict) throw new CodexSessionHomeError("codex_session_home_unproven");
    return false;
  } finally { db?.close(); }
  if (!row) return false;
  if (typeof row.rollout_path !== "string") throw new CodexSessionHomeError("codex_session_home_unproven");
  const target = await fs.realpath(row.rollout_path).catch(error => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new CodexSessionHomeError("codex_session_home_unproven");
    throw error;
  });
  if (!["sessions", "archived_sessions"].some(part => target.startsWith(path.join(home, part) + path.sep)) ||
      !target.endsWith(`-${threadId}.jsonl`)) throw new CodexSessionHomeError("codex_session_home_unproven");
  const file = await fs.open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    if (!(await file.stat()).isFile()) throw new CodexSessionHomeError("codex_session_home_unproven");
    const buffer = Buffer.alloc(256 * 1024);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    const newline = buffer.subarray(0, bytesRead).indexOf(10);
    if (newline < 0) throw new CodexSessionHomeError("codex_session_home_unproven");
    let header;
    try { header = JSON.parse(buffer.subarray(0, newline).toString("utf8")); }
    catch (error) {
      if (error instanceof SyntaxError) throw new CodexSessionHomeError("codex_session_home_unproven");
      throw error;
    }
    if (!header || typeof header !== "object" || header.type !== "session_meta" || header.payload?.id !== threadId) throw new CodexSessionHomeError("codex_session_home_unproven");
    return true;
  } finally { await file.close(); }
}

/** A compatible server-authorized resume may retain its old private launch home.
 * The account/epoch and current skill/config identity still fence new sessions.
 * Legacy homes are discovered only inside this company's agent-specific roots. */
export async function selectCodexSessionHome(input: CodexSessionHomeInput): Promise<string> {
  if (!input.sessionId) return input.defaultHome;
  if (!UUID.test(input.sessionId) || !managedAiSessionIdentityCompatible(input.saved.paperclipAiCredentialIdentity,
      input.credentialIdentity, input.tokenCredentialIdentity ?? input.credentialIdentity)) {
    throw new CodexSessionHomeError("codex_session_home_identity_unproven");
  }
  if (input.saved.codexHome !== undefined) {
    const compatibleBinding = input.allowCompatibleRebind
      && typeof input.saved.codexHomeIdentity === "string" && /^[a-f0-9]{64}$/.test(input.saved.codexHomeIdentity)
      && typeof input.saved.__paperclipConfigFingerprint === "string" && /^v[1-9][0-9]*:sha256:[a-f0-9]{64}$/.test(input.saved.__paperclipConfigFingerprint);
    if ((input.saved.codexHomeIdentity !== input.identity && !compatibleBinding) || typeof input.saved.codexHome !== "string") {
      throw new CodexSessionHomeError("codex_session_home_identity_unproven");
    }
    for (const root of input.roots) {
      const realRoot = await fs.realpath(root).catch(error => {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
      });
      const parent = path.dirname(path.resolve(input.saved.codexHome));
      if (!realRoot || (parent !== realRoot && parent !== path.resolve(root))) continue;
      const home = await directory(input.saved.codexHome, root);
      if (home && await ownsThread(home, input.sessionId, true)) return home;
    }
    throw new CodexSessionHomeError("codex_session_home_unavailable");
  }
  // Old releases saved a thread ID but omitted the launch home. Recover that
  // exact existing home; do not transplant a rollout into a different account.
  const candidates: string[] = [];
  let inspected = 0;
  let unsupportedIndex = false;
  for (const root of input.roots) {
    let entries;
    try { entries = await fs.readdir(root, { withFileTypes: true }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; }
    const legacy = entries.filter(entry => entry.isDirectory() && /^[a-f0-9]{64}$/.test(entry.name));
    if (inspected + legacy.length > MAX_LEGACY_HOMES) throw new CodexSessionHomeError("codex_session_home_lookup_limit");
    inspected += legacy.length;
    for (const entry of legacy) {
      const home = await directory(path.join(root, entry.name), root);
      try { if (home && await ownsThread(home, input.sessionId)) candidates.push(home); }
      catch (error) {
        if (!(error instanceof CodexSessionHomeError) || error.code !== "codex_session_index_schema_unsupported") throw error;
        unsupportedIndex = true;
      }
    }
  }
  if (candidates.length === 0 && unsupportedIndex) throw new CodexSessionHomeError("codex_session_index_schema_unsupported");
  if (candidates.length !== 1) throw new CodexSessionHomeError(candidates.length ? "codex_session_home_ambiguous" : "codex_session_home_unavailable");
  return candidates[0]!;
}

const TOKEN_TAIL_BYTES = 4 * 1024 * 1024;

export interface CodexSessionTokenTotal {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
}

const tokenCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/**
 * The session's running token total from the last `token_count` event in its
 * own rollout file: the starting point of a resumed run. The rollout is located
 * through the same checked native index lookup as session-home selection and
 * only its bounded tail is read. Returns null when the total cannot be proven;
 * callers must then report usage as incomplete, never as the session total.
 */
export async function readCodexSessionTokenTotal(home: string, threadId: string): Promise<CodexSessionTokenTotal | null> {
  if (!UUID.test(threadId)) return null;
  try {
    const realHome = await fs.realpath(home);
    const sqlite = path.join(realHome, CODEX_NATIVE_INDEX_FILE);
    const stat = await fs.lstat(sqlite);
    if (!stat.isFile() || stat.isSymbolicLink()) return null;
    let row: Record<string, unknown> | undefined;
    const db = new DatabaseSync(sqlite, { readOnly: true, allowExtension: false });
    try {
      db.exec("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA busy_timeout=250");
      row = db.prepare("SELECT rollout_path FROM threads WHERE id = ?").get(threadId);
    } finally { db.close(); }
    if (!row || typeof row.rollout_path !== "string") return null;
    const target = await fs.realpath(row.rollout_path);
    if (!["sessions", "archived_sessions"].some(part => target.startsWith(path.join(realHome, part) + path.sep)) ||
        !target.endsWith(`-${threadId}.jsonl`)) return null;
    const file = await fs.open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const { size, isFile } = await file.stat().then(s => ({ size: s.size, isFile: s.isFile() }));
      if (!isFile) return null;
      const start = Math.max(0, size - TOKEN_TAIL_BYTES);
      const buffer = Buffer.alloc(size - start);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, start);
      // A short read cannot prove what the end of the file holds.
      if (bytesRead !== buffer.length) return null;
      const lines = buffer.toString("utf8").split("\n");
      for (let index = lines.length - 1; index >= (start > 0 ? 1 : 0); index -= 1) {
        const line = lines[index]!;
        if (!line.includes('"token_count"')) continue;
        let event: any;
        // The latest token event is unreadable: its total is unknown, not absent.
        try { event = JSON.parse(line); } catch { return null; }
        if (event?.payload?.type !== "token_count") continue;
        // An event without usage info (for example rate limits only) carries no total.
        if (event.payload.info == null) continue;
        const total = event.payload.info.total_token_usage;
        // Usage info without a usable total (e.g. only last_token_usage) is unknown too.
        if (!total || typeof total !== "object") return null;
        const { input_tokens: input, cached_input_tokens: cached = 0, output_tokens: output } = total;
        if (!tokenCount(input) || !tokenCount(output) || !tokenCount(cached) || cached > input) return null;
        return { inputTokens: input, cachedInputTokens: cached, outputTokens: output };
      }
      // A whole file with no token_count event is a session that has not run a
      // model request yet; a truncated window proves nothing.
      return start === 0 ? { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 } : null;
    } finally { await file.close(); }
  } catch { return null; }
}
