import { canonicalJson, sha256 } from "./staging-sanitize.mjs";

// Decision ledger interface for the staging approval gate (OSA-783 synthesis
// C-5). Only an in-memory compare-and-set store exists here. A persistent
// store waits on the CTO's U-2 ruling and its real-API concurrency test.
//
// A store implements:
//   read(identity) -> { revision, entries }             (revision 0 = empty)
//   compareAndSet(identity, expectedRevision, entries)  -> { ok, revision }
// Callers read through readLedger, never store.read directly.

export const TERMINAL = new Set(["refused", "would_grant_dry_run", "not_applicable_no_runtime_change", "granted"]);
const MAX_CAS_ATTEMPTS = 8;

// Full-length identity. policyVersion and inputsHash are attributes of an
// attempt, so a policy change can never create a second identity.
export function gateIdentity({ companyId, repository, prNumber, baseRef, headSha, baseSha, gate }) {
  const parts = [companyId, repository, prNumber, baseRef, headSha, baseSha, gate];
  if (parts.some((part) => part === undefined || part === null || String(part).includes("|") || String(part) === "")) {
    throw new Error("A gate identity needs every component.");
  }
  return sha256(parts.map(String).join("|"));
}

export function createMemoryLedger() {
  const store = new Map();
  return {
    async read(identity) {
      const record = store.get(identity) ?? { revision: 0, entries: [] };
      return { revision: record.revision, entries: record.entries.map((entry) => ({ ...entry })) };
    },
    async compareAndSet(identity, expectedRevision, entries) {
      const current = store.get(identity) ?? { revision: 0, entries: [] };
      if (current.revision !== expectedRevision) return { ok: false, revision: current.revision };
      const revision = current.revision + 1;
      store.set(identity, { revision, entries: entries.map((entry) => ({ ...entry })) });
      return { ok: true, revision };
    },
  };
}

// Effective state: none -> refused* -> granted (once) -> invalidated.
export function effectiveState(entries) {
  if (entries.some((entry) => entry.status === "invalidated")) return "invalidated";
  if (entries.some((entry) => entry.status === "granted")) return "granted";
  return entries.some((entry) => TERMINAL.has(entry.status)) ? "evaluated" : "none";
}

// The dedup key of an attempt (OSA786-FU-3b). It binds the outcome-affecting
// inputs to the computed outcome, so a changed outcome is never a duplicate,
// even when an input was left out of inputsHash.
export function attemptKey(inputsHash, status, reasons) {
  return sha256(canonicalJson({ inputsHash, status, reasons: [...reasons].sort() }));
}

// OSA787-FU-LEDGER-INTEGRITY: thrown when a stored entry does not match its
// own content. The evaluator turns it into a refusal with `code`.
export const LEDGER_INTEGRITY_MISMATCH = "ledger_integrity_mismatch";
export class LedgerIntegrityError extends Error {
  constructor(attempt) {
    super(`Ledger entry ${attempt} does not match its recomputed dedup key.`);
    this.code = LEDGER_INTEGRITY_MISMATCH;
  }
}

// Reads one identity and recomputes the dedup key of every stored entry. A
// stored outcome must carry exactly attemptKey(inputsHash, status, reasons);
// a `pending` or `invalidated` entry carries no key; any other status is
// unknown. A single mismatch anywhere refuses the whole read, so a corrupted
// or forged entry can neither suppress an append nor be counted as a state.
export async function readLedger(ledger, identity) {
  const { revision, entries } = await ledger.read(identity);
  entries.forEach((entry, index) => {
    if (!entryIntact(entry)) throw new LedgerIntegrityError(index + 1);
  });
  return { revision, entries };
}

function entryIntact(entry) {
  if (!TERMINAL.has(entry?.status)) {
    return (entry?.status === "pending" || entry?.status === "invalidated") && entry.dedupKey === undefined;
  }
  try {
    return typeof entry.inputsHash === "string" && Array.isArray(entry.reasons ?? [])
      && entry.dedupKey === attemptKey(entry.inputsHash, entry.status, entry.reasons ?? []);
  } catch {
    return false;
  }
}

function storedOutcome(entries, dedupKey) {
  return entries.find((entry) => entry.dedupKey === dedupKey && TERMINAL.has(entry.status)) ?? null;
}

// Appends an attempt for one identity. Writes `pending` first, evaluates, then
// compare-and-sets the outcome. Entries are only ever appended; a `pending`
// entry left by a crash stays as history and the next attempt with the same
// key is evaluated again. `attempt.dedupKey` is the caller's attemptKey over
// its inputs and its computed outcome.
//
// The result says what was written, never what to decide (OSA787-FU-LEDGER-API):
//   { write: "appended", attempt, entry }  this call appended `entry`, which
//                                           may be a downgraded refusal
//   { write: "duplicate", attempt }        a stored outcome has the same key;
//                                           nothing appended, no entry exposed
//   { write: "lost_grant_race", attempt, winner }
//                                           this call evaluated `granted` but
//                                           another writer's grant was stored
//                                           first; nothing appended
// `winner` is the only stored entry the API ever returns. `granted` is
// accepted at most once per identity and never after `invalidated`: a grant
// on an already granted or invalidated identity is appended as a refusal.
// Every read goes through readLedger and throws LedgerIntegrityError on a
// mismatch.
export async function recordAttempt(ledger, identity, attempt, evaluate) {
  if (typeof attempt?.dedupKey !== "string" || attempt.dedupKey === "") {
    throw new Error("An attempt needs a dedup key.");
  }
  let claimed = null;
  let state = "none";
  let pending = null;
  for (let tries = 0; tries < MAX_CAS_ATTEMPTS && !claimed; tries += 1) {
    const { revision, entries } = await readLedger(ledger, identity);
    // A stored grant is not a duplicate: the attempt is evaluated against the
    // granted state and recorded as `already_granted` or `invalidated`.
    const previous = storedOutcome(entries, attempt.dedupKey);
    if (previous && previous.status !== "granted") return { write: "duplicate", attempt: previous.attempt };
    state = effectiveState(entries);
    const { dedupKey: _claimKey, ...claim } = attempt;
    pending = { ...claim, status: "pending", attempt: entries.length + 1 };
    const written = await ledger.compareAndSet(identity, revision, [...entries, pending]);
    if (written.ok) claimed = written;
  }
  if (!claimed) throw new Error("Ledger compare-and-set did not settle.");
  const outcome = await evaluate({ state });
  let entry = { ...pending, ...outcome };
  if (entry.status === "granted" && (state === "granted" || state === "invalidated")) {
    entry = { ...entry, status: "refused", reasons: [state === "granted" ? "already_granted" : "invalidated"] };
  }
  const keyed = (value) => ({ ...value, dedupKey: attemptKey(value.inputsHash, value.status, value.reasons ?? []) });
  entry = keyed(entry);
  for (let tries = 0; tries < MAX_CAS_ATTEMPTS; tries += 1) {
    const { revision, entries } = await readLedger(ledger, identity);
    if (entry.status === "granted") {
      const winner = entries.find((candidate) => candidate.status === "granted");
      if (winner) return { write: "lost_grant_race", attempt: winner.attempt, winner: { ...winner } };
      if (effectiveState(entries) === "invalidated") entry = keyed({ ...entry, status: "refused", reasons: ["invalidated"] });
    }
    const previous = storedOutcome(entries, entry.dedupKey);
    if (previous) return { write: "duplicate", attempt: previous.attempt };
    const appended = { ...entry, attempt: entries.length + 1 };
    const written = await ledger.compareAndSet(identity, revision, [...entries, appended]);
    if (written.ok) return { write: "appended", attempt: appended.attempt, entry: { ...appended } };
  }
  throw new Error("Ledger compare-and-set did not settle.");
}

// Appends an invalidation. History is never rewritten and nothing is re-granted.
export async function invalidate(ledger, identity, reason, observedAt) {
  for (let tries = 0; tries < MAX_CAS_ATTEMPTS; tries += 1) {
    const { revision, entries } = await readLedger(ledger, identity);
    const written = await ledger.compareAndSet(identity, revision,
      [...entries, { status: "invalidated", reasons: [reason], observedAt, attempt: entries.length + 1 }]);
    if (written.ok) return written;
  }
  throw new Error("Ledger compare-and-set did not settle.");
}
