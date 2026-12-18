import type { Db } from "@paperclipai/db";
import { BrokerNotPublishedError, type BrokerChannel } from "./channel.js";
import type { BrokerClock } from "./clock.js";
import { boundOutput } from "./output.js";
import { acceptBrokerSequence, authorizeStart, renewOperationLease, transitionOperation, type FenceTrace, type LockedRunContext, type OperationBinding } from "./operations.js";
import { BROKER_BOUNDS, type SealedBrokerPolicy } from "./policy.js";
import { BROKER_ISSUER_PREFIX, CONTROL_ISSUER, signMessage, verifyMessage, type Envelope, type Grant, type KeyRing } from "./protocol.js";

export type BrokerCallOutcome =
  | { outcome: "completed"; grantId: string; state: string; exitCode: number | null; stopReason: string | null; output: string; truncated: boolean; outputSha256: string; cleanup: string }
  | { outcome: "failed"; grantId: string; code: string }
  | { outcome: "unknown"; grantId: string; code: string; guidance: string };

const UNKNOWN_GUIDANCE = "The brokered command may have run. Its workspace stays held until the broker's authenticated state is reconciled; this call will not execute again.";

export type BrokerControlDeps = {
  db: Db;
  channel: BrokerChannel;
  ring: KeyRing;
  clock: BrokerClock;
  hostId: string;
  policy: SealedBrokerPolicy;
  /** Takes the run-row lock used by authorized mutations, inside the given transaction. */
  lockRun: (tx: Db) => Promise<LockedRunContext>;
  /** Full authority recheck inside the fence transaction, after every fence lock is held. */
  recheck: (tx: Db, locked: LockedRunContext) => Promise<void>;
  /** Authority check for lease renewal; a throw stops renewal and cancels. */
  authorize: () => Promise<void>;
  pollMs?: number;
  trace?: FenceTrace;
};

/**
 * Runs one admitted grant to a settled outcome. The operation row was
 * written as `intent` in the caller's receipt transaction. Before publication
 * a failure settles `not_started`; after it, any failure settles `unknown`.
 */
export async function runBrokeredGrant(deps: BrokerControlDeps, grant: Grant): Promise<BrokerCallOutcome> {
  const { db, clock } = deps;
  const audience = `${BROKER_ISSUER_PREFIX}${deps.hostId}`;
  let seq = 0;
  const send = (type: string, body: Record<string, unknown>) => deps.channel.send(signMessage(deps.ring, {
    type, direction: "control_to_broker", issuer: CONTROL_ISSUER, audience, companyId: grant.companyId, runId: grant.runId,
    grantId: grant.grantId, seq: ++seq, issuedAt: clock.now(), body: { grantId: grant.grantId, ...body } }));
  try {
    await send("grant", { ...grant });
  } catch (error) {
    if (error instanceof BrokerNotPublishedError) {
      await transitionOperation(db, grant.grantId, "not_started");
      return { outcome: "failed", grantId: grant.grantId, code: error.code };
    }
    await transitionOperation(db, grant.grantId, "unknown");
    return { outcome: "unknown", grantId: grant.grantId, code: "broker_publication_uncertain", guidance: UNKNOWN_GUIDANCE };
  }
  try {
    await transitionOperation(db, grant.grantId, "published", { leaseExpiresAt: new Date(grant.expiresAt) });
    const outcome = await follow(deps, grant, audience, send);
    // A settled grant's reply box is dropped; an unknown one keeps it for reconciliation.
    if (outcome.outcome !== "unknown") await deps.channel.release?.(grant.grantId).catch(() => {});
    return outcome;
  } catch {
    await transitionOperation(db, grant.grantId, "unknown").catch(() => {});
    return { outcome: "unknown", grantId: grant.grantId, code: "broker_settlement_uncertain", guidance: UNKNOWN_GUIDANCE };
  }
}

async function follow(deps: BrokerControlDeps, grant: Grant, audience: string, send: (type: string, body: Record<string, unknown>) => Promise<void>): Promise<BrokerCallOutcome> {
  const { db, clock } = deps;
  const binding: OperationBinding = { companyId: grant.companyId, issueId: grant.issueId, agentId: grant.agentId, runId: grant.runId };
  // The broker must start before grant expiry and stop on lease expiry; this deadline only bounds how long the control plane waits.
  const deadline = grant.expiresAt + grant.effectiveTimeoutMs + 4 * BROKER_BOUNDS.leaseMs + 10_000;
  let started = false, cancelled = false, nextRenewal = 0;
  const cancel = async (reason: string) => { if (!cancelled) { cancelled = true; await send("cancel", { reason }); } };
  while (clock.now() < deadline) {
    for (const raw of await deps.channel.receive(grant.grantId)) {
      let envelope: Envelope;
      try {
        envelope = verifyMessage(deps.ring, raw, { direction: "broker_to_control", issuer: audience, audience: CONTROL_ISSUER, now: clock.now() });
        if (envelope.grantId !== grant.grantId || envelope.companyId !== grant.companyId || envelope.runId !== grant.runId) continue;
        await acceptBrokerSequence(db, grant.grantId, envelope.seq);
      } catch { continue; }
      const body = envelope.body;
      if (envelope.type === "rejected") {
        // Authenticated broker state: refused before any create.
        await transitionOperation(db, grant.grantId, "not_started");
        return { outcome: "failed", grantId: grant.grantId, code: typeof body.code === "string" ? body.code : "broker_rejected" };
      }
      if (envelope.type === "start_request" && !started && !cancelled) {
        try {
          const token = await authorizeStart(db, { ...binding, grantId: grant.grantId, containerId: String(body.containerId), now: clock.now(),
            lockRun: deps.lockRun, recheck: deps.recheck, trace: deps.trace });
          await send("start_token", { containerId: body.containerId, tokenId: token.tokenId, expiresAt: token.tokenExpiresAt, leaseExpiresAt: token.leaseExpiresAt });
          nextRenewal = clock.now() + Math.floor(BROKER_BOUNDS.leaseMs / 3);
        } catch {
          // Revoked or expired before start_authorized committed: the broker must not start.
          await cancel("start_refused");
        }
      }
      if (envelope.type === "started") {
        started = true;
        await transitionOperation(db, grant.grantId, "started", {}, row => {
          if (row.containerId !== body.containerId || row.startTokenId !== body.tokenId) throw new Error("broker_started_identity_mismatch");
        });
      }
      if (envelope.type === "result") return settle(deps, grant, body);
    }
    if (started && !cancelled && clock.now() >= nextRenewal) {
      try {
        await deps.authorize();
        const leaseExpiresAt = clock.now() + BROKER_BOUNDS.leaseMs;
        await send("lease", { leaseExpiresAt });
        await renewOperationLease(db, grant.grantId, leaseExpiresAt);
      } catch { await cancel("authority_revoked"); }
      nextRenewal = clock.now() + Math.floor(BROKER_BOUNDS.leaseMs / 3);
    }
    await clock.sleep(deps.pollMs ?? 20);
  }
  await cancel("control_deadline").catch(() => {});
  await transitionOperation(db, grant.grantId, "unknown");
  return { outcome: "unknown", grantId: grant.grantId, code: "broker_result_missing", guidance: UNKNOWN_GUIDANCE };
}

async function settle(deps: BrokerControlDeps, grant: Grant, body: Record<string, unknown>): Promise<BrokerCallOutcome> {
  const cleanup = body.cleanup && typeof body.cleanup === "object" ? (body.cleanup as Record<string, unknown>).status : null;
  // Re-bound on receipt: the receipt stores only sanitized bounded output and its digest.
  const bounded = boundOutput(Buffer.from(typeof body.output === "string" ? body.output : "", "utf8"), BROKER_BOUNDS.outputBytes, body.truncated === true);
  const state = typeof body.state === "string" ? body.state : "unknown";
  const result = { state, exitCode: typeof body.exitCode === "number" ? body.exitCode : null,
    stopReason: typeof body.stopReason === "string" ? body.stopReason.slice(0, 200) : null,
    output: bounded.output, truncated: bounded.truncated, outputSha256: bounded.outputSha256, cleanup: cleanup === "verified" ? "verified" : "quarantined" };
  const settled = await transitionOperation(deps.db, grant.grantId, result.cleanup === "verified" ? "torn_down" : "quarantined",
    { result, quarantineReason: result.cleanup === "verified" ? null : String((body.cleanup as Record<string, unknown> | undefined)?.reason ?? "broker_cleanup_unverified").slice(0, 200) });
  // A late result after a terminal state never overwrites it.
  if (!settled) return { outcome: "unknown", grantId: grant.grantId, code: "broker_result_after_terminal", guidance: UNKNOWN_GUIDANCE };
  return { outcome: "completed", grantId: grant.grantId, ...result };
}
