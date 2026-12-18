import { randomBytes } from "node:crypto";
import { and, eq, inArray, notInArray, sql } from "drizzle-orm";
import { companies, companyMemberships, heartbeatRuns, nativeWorkspaceCommandOperations as operations, type Db } from "@paperclipai/db";
import { BROKER_BOUNDS, parseCommandConfinement, type CommandConfinement } from "./policy.js";

/**
 * Durable broker operation record (X04). State only moves forward along
 * NEXT. A failure after publication settles `unknown`, never `failed`, and
 * every state except `not_started` and `torn_down` keeps the workspace held.
 */
export type OperationState = "intent" | "published" | "start_authorized" | "started" | "exited" | "stopped" | "collected"
  | "torn_down" | "not_started" | "unknown" | "quarantined";
const NEXT: Record<OperationState, OperationState[]> = {
  intent: ["published", "not_started", "unknown"],
  published: ["start_authorized", "stopped", "not_started", "unknown", "quarantined", "torn_down"],
  start_authorized: ["started", "stopped", "unknown", "quarantined", "torn_down"],
  started: ["exited", "stopped", "unknown", "quarantined", "torn_down"],
  exited: ["collected", "unknown", "quarantined", "torn_down"],
  stopped: ["collected", "unknown", "quarantined", "torn_down"],
  collected: ["torn_down", "unknown", "quarantined"],
  // Only authenticated broker state or an operator release (recorded IDs) leaves these.
  unknown: ["torn_down", "quarantined", "not_started"],
  quarantined: ["torn_down"],
  torn_down: [],
  not_started: [],
};
export const RELEASED_STATES: OperationState[] = ["not_started", "torn_down"];

export class BrokerOperationError extends Error {
  constructor(readonly code: string) { super(code); this.name = "BrokerOperationError"; }
}
const fail = (code: string): never => { throw new BrokerOperationError(code); };
const record = (value: unknown) => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

export type OperationRow = typeof operations.$inferSelect;
type Tx = Db;
export type OperationBinding = { companyId: string; issueId: string; agentId: string; runId: string };

/**
 * Inside the caller's run-locked transaction, so the intent commits atomically
 * with the pending receipt. One active or quarantined operation per workspace,
 * and at most BROKER_BOUNDS.companyActive per company.
 */
export async function admitOperation(tx: Tx, input: OperationBinding & {
  confinement: Extract<CommandConfinement, { mode: "broker" }>;
  grantId: string; callKey: string; vectorId: string; vectorDigest: string;
}) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`workspace-command-broker:${input.companyId}`}, 0))`);
  const active = await tx.select({ grantId: operations.grantId, workspaceKey: operations.workspaceKey, state: operations.state }).from(operations)
    .where(and(eq(operations.companyId, input.companyId), notInArray(operations.state, RELEASED_STATES)));
  if (active.some(row => row.workspaceKey === input.confinement.workspaceKey)) {
    fail(active.some(row => row.workspaceKey === input.confinement.workspaceKey && ["quarantined", "unknown"].includes(row.state))
      ? "broker_workspace_quarantined" : "broker_workspace_busy");
  }
  if (active.length >= BROKER_BOUNDS.companyActive) fail("broker_company_capacity");
  const [row] = await tx.insert(operations).values({
    companyId: input.companyId, issueId: input.issueId, runId: input.runId, agentId: input.agentId,
    grantId: input.grantId, callKey: input.callKey, workspaceKey: input.confinement.workspaceKey,
    workspaceGeneration: input.confinement.workspaceGeneration, vectorId: input.vectorId, vectorDigest: input.vectorDigest,
    policyDigest: input.confinement.policyDigest, state: "intent",
  }).returning();
  return row!;
}

/** Conditional, monotonic transition. Returns null when the row already moved past `to` or is terminal. */
export async function transitionOperation(db: Db, grantId: string, to: OperationState, patch: Partial<typeof operations.$inferInsert> = {},
  guard?: (row: OperationRow) => void) {
  return db.transaction(async tx => {
    const [row] = await tx.select().from(operations).where(eq(operations.grantId, grantId)).for("update");
    if (!row) return fail("broker_operation_missing");
    if (!NEXT[row.state as OperationState]?.includes(to)) return null;
    guard?.(row);
    const [updated] = await tx.update(operations).set({ ...patch, state: to, updatedAt: new Date() })
      .where(eq(operations.grantId, grantId)).returning();
    return updated!;
  });
}

/** Accept a broker-to-control sequence number once and in order, durably. */
export async function acceptBrokerSequence(db: Db, grantId: string, seq: number) {
  const updated = await db.update(operations).set({ brokerSequence: seq })
    .where(and(eq(operations.grantId, grantId), sql`${operations.brokerSequence} < ${seq}`)).returning({ grantId: operations.grantId });
  if (!updated.length) fail("broker_message_sequence_replayed");
}

export type FenceTrace = (event: string) => void | Promise<void>;

/**
 * F1 launch fence. Takes the same locks as authorized run mutations (issue,
 * run and agent rows, via `lockRun`), then the company row and the
 * responsible person's membership row in share mode, then the operation row.
 * Every invalidator writes one of those rows, so it commits either before
 * this check (and start is refused) or after `start_authorized` commits
 * (and is handled as after-start by stopping lease renewal and cancelling).
 */
export type LockedRunContext = { run: typeof heartbeatRuns.$inferSelect };
export async function authorizeStart<C extends LockedRunContext>(db: Db, input: OperationBinding & {
  grantId: string; containerId: string; now: number;
  lockRun: (tx: Tx) => Promise<C>;
  recheck: (tx: Tx, locked: C) => Promise<void>;
  trace?: FenceTrace;
}) {
  if (!/^[a-f0-9]{64}$/.test(input.containerId)) fail("broker_container_id_invalid");
  return db.transaction(async tx => {
    const locked = await input.lockRun(tx as unknown as Tx), { run } = locked;
    await input.trace?.("fence:run_locked");
    const [company] = await tx.select({ status: companies.status }).from(companies).where(eq(companies.id, input.companyId)).for("share");
    if (company?.status !== "active") fail("broker_start_company_inactive");
    if (run.responsibleUserId) {
      const [membership] = await tx.select({ status: companyMemberships.status }).from(companyMemberships).where(and(
        eq(companyMemberships.companyId, input.companyId), eq(companyMemberships.principalType, "user"),
        eq(companyMemberships.principalId, run.responsibleUserId))).for("share");
      if (membership?.status !== "active") fail("broker_start_company_access_revoked");
    }
    const [operation] = await tx.select().from(operations).where(and(eq(operations.grantId, input.grantId),
      eq(operations.companyId, input.companyId), eq(operations.runId, input.runId))).for("update");
    if (!operation || operation.state !== "published") fail("broker_start_state_invalid");
    if (!operation!.leaseExpiresAt || operation!.leaseExpiresAt.getTime() <= input.now) fail("broker_start_grant_expired");
    const confinement = parseCommandConfinement(record(run.resultJson).commandConfinement);
    if (confinement?.mode !== "broker" || confinement.workspaceKey !== operation!.workspaceKey
      || confinement.workspaceGeneration !== operation!.workspaceGeneration) fail("broker_start_workspace_generation_changed");
    if (confinement?.mode === "broker" && confinement.policyDigest !== operation!.policyDigest) fail("broker_start_policy_changed");
    await input.recheck(tx as unknown as Tx, locked);
    const tokenId = randomBytes(16).toString("hex");
    const tokenExpiresAt = input.now + BROKER_BOUNDS.startTokenTtlMs;
    const leaseExpiresAt = input.now + BROKER_BOUNDS.leaseMs;
    await tx.update(operations).set({ state: "start_authorized", containerId: input.containerId, startTokenId: tokenId,
      startTokenExpiresAt: new Date(tokenExpiresAt), leaseExpiresAt: new Date(leaseExpiresAt), updatedAt: new Date() })
      .where(eq(operations.grantId, input.grantId));
    await input.trace?.("fence:start_authorized");
    return { tokenId, tokenExpiresAt, leaseExpiresAt };
  });
}

/** Lease renewal after start. Revocation stops renewal; the broker stops at lease expiry. */
export async function renewOperationLease(db: Db, grantId: string, leaseExpiresAt: number) {
  await db.update(operations).set({ leaseExpiresAt: new Date(leaseExpiresAt), updatedAt: new Date() })
    .where(and(eq(operations.grantId, grantId), inArray(operations.state, ["start_authorized", "started"])));
}

/** Workspace generation bump: an update of the run row, so it serializes with the fence. */
export async function bumpCommandWorkspaceGeneration(db: Db, input: { companyId: string; runId: string }) {
  return db.transaction(async tx => {
    const [run] = await tx.select({ resultJson: heartbeatRuns.resultJson }).from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.id, input.runId), eq(heartbeatRuns.companyId, input.companyId))).for("update");
    const confinement = parseCommandConfinement(record(run?.resultJson).commandConfinement);
    if (confinement?.mode !== "broker") return null;
    const next = { ...confinement, workspaceGeneration: confinement.workspaceGeneration + 1 };
    await tx.update(heartbeatRuns).set({ resultJson: sql`coalesce(${heartbeatRuns.resultJson}, '{}'::jsonb) || ${JSON.stringify({ commandConfinement: next })}::jsonb` })
      .where(eq(heartbeatRuns.id, input.runId));
    return next.workspaceGeneration;
  });
}

/**
 * Write the run's confinement once. An existing record is never replaced, so
 * a removed or changed policy cannot move a broker or disabled run to legacy.
 */
export async function bindRunCommandConfinement(db: Db, input: { companyId: string; runId: string; decided: CommandConfinement }) {
  return db.transaction(async tx => {
    const [run] = await tx.select({ resultJson: heartbeatRuns.resultJson }).from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.id, input.runId), eq(heartbeatRuns.companyId, input.companyId))).for("update");
    if (!run) return fail("broker_run_missing");
    const raw = record(run.resultJson).commandConfinement;
    if (raw !== undefined) return parseCommandConfinement(raw) ?? { version: 1 as const, mode: "disabled" as const, reason: "broker_confinement_record_invalid" };
    // A run with broker operations but no record lost it; never treat that as legacy.
    const [prior] = await tx.select({ grantId: operations.grantId }).from(operations).where(eq(operations.runId, input.runId)).limit(1);
    const decided: CommandConfinement = prior ? { version: 1, mode: "disabled", reason: "broker_confinement_record_missing" } : input.decided;
    await tx.update(heartbeatRuns).set({ resultJson: sql`coalesce(${heartbeatRuns.resultJson}, '{}'::jsonb) || ${JSON.stringify({ commandConfinement: decided })}::jsonb` })
      .where(eq(heartbeatRuns.id, input.runId));
    return decided;
  });
}

/** Operations left in doubt by a lost coordinator. Never guesses an outcome. */
export async function markOperationsInDoubt(db: Db, grantIds: string[]) {
  const settled: string[] = [];
  for (const grantId of grantIds) if (await transitionOperation(db, grantId, "unknown")) settled.push(grantId);
  return settled;
}

/** Operator release of a quarantined or unknown operation, bound to its recorded container ID. */
export async function releaseQuarantinedOperation(db: Db, input: { companyId: string; grantId: string; containerId: string | null }) {
  return db.transaction(async tx => {
    const [row] = await tx.select().from(operations).where(and(eq(operations.grantId, input.grantId), eq(operations.companyId, input.companyId))).for("update");
    if (!row || !["quarantined", "unknown"].includes(row.state)) fail("broker_release_state_invalid");
    if (row!.containerId !== input.containerId) fail("broker_release_identity_mismatch");
    await tx.update(operations).set({ state: "torn_down", updatedAt: new Date() }).where(eq(operations.grantId, input.grantId));
    return true;
  });
}

export async function readOperation(db: Db, grantId: string) {
  const [row] = await db.select().from(operations).where(eq(operations.grantId, grantId));
  return row ?? null;
}
