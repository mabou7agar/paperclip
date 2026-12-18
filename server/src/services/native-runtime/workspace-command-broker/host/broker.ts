import path from "node:path";
import type { BrokerChannel } from "../channel.js";
import type { BrokerClock } from "../clock.js";
import { OutputCapture } from "../output.js";
import { BROKER_BOUNDS } from "../policy.js";
import { BROKER_ISSUER_PREFIX, CONTROL_ISSUER, parseGrant, SequenceGuard, signMessage, verifyMessage, type Envelope, type Grant, type KeyRing } from "../protocol.js";
import { effectiveConfigMismatches, type ContainerSpec, type ImagePins } from "./container.js";
import type { BrokerLedger, JournalEvent, LedgerEntry } from "./ledger.js";

/** The only Docker operations the broker uses. Every call names a recorded 64-hex container ID; nothing is removed by name. */
export interface DockerPort {
  /** Returns the cidfile ID. Throws DockerAmbiguousError when an object may exist without a recorded ID. */
  create(spec: ContainerSpec): Promise<string>;
  /** Null means the daemon answered not-found for this ID. */
  inspect(containerId: string): Promise<unknown | null>;
  start(containerId: string): Promise<void>;
  /** The command's exit status. Throws when the wait itself failed; that is never a command exit. */
  wait(containerId: string): Promise<number>;
  kill(containerId: string): Promise<void>;
  logs(containerId: string, capture: OutputCapture): Promise<void>;
  /** Returns the ID the daemon echoed. */
  remove(containerId: string): Promise<string>;
}
export class DockerAmbiguousError extends Error {
  constructor(message = "broker_create_ambiguous") { super(message); this.name = "DockerAmbiguousError"; }
}

/** Host facts. Null means the broker cannot determine the answer, which is never treated as absence. */
export interface HostProbe {
  rootFsUsedPercent(): Promise<number>;
  cgroupProcesses(containerId: string): Promise<number | null>;
  mountsReferencing(containerId: string): Promise<number | null>;
}

export type SealedVector = { argv: string[]; cwd: string; timeoutMs: number; digest: string };
export type BrokerHostPolicy = { digest: string; pins: ImagePins; vectors: ReadonlyMap<string, SealedVector> };
export type BrokerHostOptions = {
  hostId: string;
  channel: BrokerChannel;
  ring: KeyRing;
  ledger: BrokerLedger;
  docker: DockerPort;
  probe: HostProbe;
  clock: BrokerClock;
  policy: BrokerHostPolicy;
  seccompFile: string;
  scratchRoot: string;
  pollMs?: number;
  /** Wall-clock bound on each Docker or host call, so an unresponsive daemon cannot hold supervision forever. */
  portTimeoutMs?: number;
  /** After a stop, how long (broker clock) to wait for the command to exit before liveness is unknown. */
  stopGraceMs?: number;
};

export type CleanupStatus = { status: "verified" | "quarantined"; container: string; cgroup: string; mounts: string; reason?: string };
export type BrokerResultBody = {
  grantId: string;
  state: "exited" | "stopped" | "setup_failed" | "wait_failed";
  containerId: string | null;
  exitCode: number | null;
  stopReason: string | null;
  output: string;
  truncated: boolean;
  outputSha256: string;
  cleanup: CleanupStatus;
};

class AdmissionGate {
  #active = new Map<string, string>();
  #queue: Array<{ grantId: string; companyId: string }> = [];
  #companyActive(companyId: string) { return [...this.#active.values()].filter(value => value === companyId).length; }
  #fits(companyId: string) { return this.#active.size < BROKER_BOUNDS.hostActive && this.#companyActive(companyId) < BROKER_BOUNDS.companyActive; }
  get active() { return this.#active.size; }
  get queued() { return this.#queue.length; }

  async acquire(grantId: string, companyId: string, deadline: number, clock: BrokerClock, pollMs: number) {
    if (!this.#queue.length && this.#fits(companyId)) { this.#active.set(grantId, companyId); return; }
    if (this.#queue.length >= BROKER_BOUNDS.hostQueue) throw new Error("broker_host_queue_full");
    const entry = { grantId, companyId };
    this.#queue.push(entry);
    try {
      for (;;) {
        if (this.#queue.find(candidate => this.#fits(candidate.companyId)) === entry) { this.#active.set(grantId, companyId); return; }
        if (clock.now() >= deadline) throw new Error("broker_queue_wait_expired");
        await clock.sleep(pollMs);
      }
    } finally { this.#queue.splice(this.#queue.indexOf(entry), 1); }
  }

  release(grantId: string) { this.#active.delete(grantId); }
}

/**
 * Root host broker (O4 flat container). Single-use admission, revalidation
 * against its own sealed copies before create, a control-plane start token
 * before start, lease-bounded execution and identity-bound teardown with a
 * per-resource absence check. Any uncertainty quarantines; nothing is evicted.
 */
export class BrokerHost {
  readonly #options: BrokerHostOptions;
  readonly #gate = new AdmissionGate();
  readonly #inbound = new SequenceGuard();
  readonly #mailboxes = new Map<string, Envelope[]>();
  readonly #handlers = new Map<string, Promise<void>>();
  readonly #outboundSeq = new Map<string, number>();
  readonly #audience: string;
  /** In-memory last resort when a blocking quarantine could not be recorded durably. */
  #hostBlocked: string | null = null;

  constructor(options: BrokerHostOptions) {
    this.#options = options;
    this.#audience = `${BROKER_ISSUER_PREFIX}${options.hostId}`;
  }

  get admission() { return { active: this.#gate.active, queued: this.#gate.queued }; }
  get pending() { return [...this.#handlers.values()]; }
  get hostBlocked() { return this.#hostBlocked; }

  /** Receive and route one batch. Unauthenticated, misdirected or replayed messages have no effect. */
  async tick() {
    const { clock, ring, ledger } = this.#options;
    for (const raw of await this.#options.channel.receive()) {
      let envelope: Envelope;
      try {
        envelope = verifyMessage(ring, raw, { direction: "control_to_broker", issuer: CONTROL_ISSUER, audience: this.#audience, now: clock.now() });
        this.#inbound.accept(envelope);
      } catch { continue; }
      if (envelope.type === "grant") {
        if (this.#handlers.has(envelope.grantId)) continue;
        const handler = this.#runGrant(envelope).catch(async () => {
          // An escaped failure leaves command liveness unknown: refuse all new work until an operator clears it.
          this.#hostBlocked ??= `broker_handler_failed:${envelope.grantId}`;
          await ledger.journal(envelope.grantId, { event: "handler_failed" }, clock.now()).catch(() => {});
        }).finally(() => { this.#handlers.delete(envelope.grantId); this.#mailboxes.delete(envelope.grantId); });
        this.#handlers.set(envelope.grantId, handler);
      } else if (this.#handlers.has(envelope.grantId)) {
        this.#mailboxes.get(envelope.grantId)?.push(envelope);
      }
    }
  }

  async #send(grant: Pick<Grant, "grantId" | "companyId" | "runId">, type: string, body: Record<string, unknown>) {
    const seq = (this.#outboundSeq.get(grant.grantId) ?? 0) + 1;
    this.#outboundSeq.set(grant.grantId, seq);
    await this.#options.channel.send(signMessage(this.#options.ring, { type, direction: "broker_to_control", issuer: this.#audience,
      audience: CONTROL_ISSUER, companyId: grant.companyId, runId: grant.runId, grantId: grant.grantId, seq, issuedAt: this.#options.clock.now(),
      body: { grantId: grant.grantId, ...body } }));
  }

  /** Next mailbox message for this grant that satisfies `accept`, or null at the deadline. */
  async #next(grantId: string, accept: (envelope: Envelope) => boolean, deadline: number) {
    const { clock, pollMs = 20 } = this.#options;
    for (;;) {
      const box = this.#mailboxes.get(grantId) ?? [];
      const index = box.findIndex(accept);
      if (index >= 0) return box.splice(index, 1)[0]!;
      if (clock.now() >= deadline) return null;
      await clock.sleep(pollMs);
    }
  }

  async #reject(grant: Pick<Grant, "grantId" | "companyId" | "runId">, code: string) {
    await this.#journal(grant.grantId, { event: "rejected", code });
    await this.#report(grant, "rejected", { code });
    await this.#options.ledger.finish(grant.grantId).catch(() => {});
  }

  /**
   * Reporting never controls supervision: journal and send failures are
   * recorded and ignored, and each attempt is bounded so a call that never
   * settles cannot hold the caller. After start, reports are not awaited at all.
   */
  async #journal(grantId: string, event: Omit<JournalEvent, "at">) {
    return this.#bounded(() => this.#options.ledger.journal(grantId, event, this.#options.clock.now()).then(() => true), false);
  }
  async #report(grant: Pick<Grant, "grantId" | "companyId" | "runId">, type: string, body: Record<string, unknown>) {
    return this.#bounded(() => this.#send(grant, type, body).then(() => true), false);
  }

  /** Bounds one Docker or host call by wall-clock time. A timeout or throw yields `fallback`. */
  async #bounded<T>(call: () => Promise<T>, fallback: T): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<T>(resolve => { timer = setTimeout(() => resolve(fallback), this.#options.portTimeoutMs ?? 10_000); });
    try { return await Promise.race([call().catch(() => fallback), timeout]); } finally { clearTimeout(timer); }
  }

  /** Admission refusals that depend on host state; rechecked after queueing. */
  async #hostRefusal() {
    const { ledger, probe } = this.#options;
    if (this.#hostBlocked) return "broker_host_liveness_unknown";
    const usage = await ledger.quarantineUsage().catch(() => null);
    if (!usage || usage.blocking > 0) return "broker_host_liveness_unknown";
    if (usage.operations >= BROKER_BOUNDS.quarantineOperations || usage.bytes >= BROKER_BOUNDS.quarantineBytes) return "broker_quarantine_capacity";
    if (await this.#bounded(() => probe.rootFsUsedPercent(), 100) >= BROKER_BOUNDS.rootFsRefusePercent) return "broker_disk_pressure";
    return null;
  }

  async #runGrant(envelope: Envelope) {
    const { clock, ledger, policy } = this.#options;
    this.#mailboxes.set(envelope.grantId, []);
    let grant: Grant;
    try { grant = parseGrant(envelope); } catch { return; }
    // Nonce first: a duplicate delivery, even after restart, never creates twice and never answers for the original.
    if (!await ledger.reserve(grant.grantId, grant.companyId)) return;
    const now = clock.now();
    if (now < grant.notBefore) return this.#reject(grant, "broker_grant_not_yet_valid");
    if (now >= grant.expiresAt) return this.#reject(grant, "broker_grant_expired");
    const vector = policy.vectors.get(grant.vectorId);
    if (!vector || vector.digest !== grant.vectorDigest) return this.#reject(grant, "broker_vector_mismatch");
    if (grant.policyDigest !== policy.digest) return this.#reject(grant, "broker_policy_mismatch");
    if (grant.manifestRootDigest !== policy.pins.manifestRootDigest || grant.imageId !== policy.pins.imageId) return this.#reject(grant, "broker_image_pin_mismatch");
    if (grant.effectiveTimeoutMs !== vector.timeoutMs) return this.#reject(grant, "broker_timeout_mismatch");
    const refusal = await this.#hostRefusal();
    if (refusal) return this.#reject(grant, refusal);
    try {
      await this.#gate.acquire(grant.grantId, grant.companyId, Math.min(clock.now() + BROKER_BOUNDS.queueWaitMs, grant.expiresAt), clock, this.#options.pollMs ?? 20);
    } catch (error) { return this.#reject(grant, error instanceof Error ? error.message : "broker_admission_refused"); }
    try {
      // Host state can change while queued.
      const late = await this.#hostRefusal();
      if (late) return await this.#reject(grant, late);
      if (clock.now() >= grant.expiresAt) return await this.#reject(grant, "broker_grant_expired");
      await this.#execute(grant, vector);
    } finally { this.#gate.release(grant.grantId); }
  }

  async #execute(grant: Grant, vector: SealedVector) {
    const { clock, ledger, docker, policy } = this.#options;
    const spec: ContainerSpec = { grantId: grant.grantId, cidfile: path.join(this.#options.scratchRoot, `${grant.grantId}.cid`),
      seccompFile: this.#options.seccompFile, argv: vector.argv, cwd: vector.cwd, pins: policy.pins };
    // The create intent must be durable before any external effect; without it, nothing is created.
    try { await ledger.journal(grant.grantId, { event: "intent_create" }, clock.now()); } catch {
      return this.#reject(grant, "broker_journal_unavailable");
    }
    let containerId: string;
    try {
      // A create that does not answer in time may still produce a container: ambiguous, retained, never deleted by name.
      const created = await this.#bounded(() => docker.create(spec), null as string | null);
      if (created === null) throw new DockerAmbiguousError("broker_create_unanswered");
      containerId = created;
      if (!/^[a-f0-9]{64}$/.test(containerId)) throw new DockerAmbiguousError("broker_cidfile_invalid");
    } catch (error) {
      if (error instanceof DockerAmbiguousError) {
        await this.#quarantine(grant, null, "broker_create_ambiguous", true);
        return this.#result(grant, { state: "setup_failed", containerId: null, stopReason: "broker_create_ambiguous",
          cleanup: { status: "quarantined", container: "unknown", cgroup: "unknown", mounts: "unknown", reason: "broker_create_ambiguous" } });
      }
      await this.#journal(grant.grantId, { event: "create_refused" });
      return this.#result(grant, { state: "setup_failed", containerId: null, stopReason: "broker_create_failed",
        cleanup: { status: "verified", container: "absent", cgroup: "absent", mounts: "absent" } });
    }
    try { return await this.#runCreated(grant, vector, containerId); } catch {
      // Anything unexpected after create: stop, remove by recorded ID, verify, else quarantine.
      return this.#stopAndCollect(grant, containerId, "broker_internal_failure", true, null);
    }
  }

  async #runCreated(grant: Grant, vector: SealedVector, containerId: string) {
    const { clock, ledger, docker, policy } = this.#options;
    await this.#journal(grant.grantId, { event: "created", containerId });
    const expected = { grantId: grant.grantId, argv: vector.argv, cwd: vector.cwd };
    const verifyConfig = () => this.#bounded(async () => effectiveConfigMismatches(await docker.inspect(containerId), policy.pins, expected), ["inspect_failed"]);
    let mismatches = await verifyConfig();
    if (mismatches.length) return this.#stopBeforeStart(grant, containerId, `broker_effective_config_mismatch:${mismatches.join(",")}`, "setup_failed");

    // Without a delivered start request no token can arrive; the grant then expires and is torn down.
    await this.#report(grant, "start_request", { containerId });
    const decision = await this.#next(grant.grantId, envelope => envelope.type === "cancel"
      || (envelope.type === "start_token" && envelope.body.containerId === containerId), grant.expiresAt);
    if (!decision) return this.#stopBeforeStart(grant, containerId, "grant_expired", "stopped");
    if (decision.type === "cancel") return this.#stopBeforeStart(grant, containerId, "cancelled", "stopped");
    const token = decision.body as { tokenId?: unknown; expiresAt?: unknown; leaseExpiresAt?: unknown };
    if (typeof token.tokenId !== "string" || typeof token.expiresAt !== "number" || typeof token.leaseExpiresAt !== "number") {
      return this.#stopBeforeStart(grant, containerId, "start_token_invalid", "stopped");
    }
    if (token.expiresAt > token.leaseExpiresAt) return this.#stopBeforeStart(grant, containerId, "start_token_outlives_lease", "stopped");
    if (!await ledger.consumeToken(grant.grantId, token.tokenId)) return this.#stopBeforeStart(grant, containerId, "start_token_reused", "stopped");
    // X06: verify the image ID and effective configuration again immediately before every start.
    mismatches = await verifyConfig();
    if (mismatches.length) return this.#stopBeforeStart(grant, containerId, `broker_effective_config_mismatch:${mismatches.join(",")}`, "setup_failed");
    if (!await this.#journal(grant.grantId, { event: "intent_start", tokenId: token.tokenId })) {
      return this.#stopBeforeStart(grant, containerId, "broker_journal_unavailable", "setup_failed");
    }
    // Final gate with no await between it and start: token, grant and lease all unexpired, no pending cancel.
    const now = clock.now();
    const gate = now >= token.expiresAt ? "start_token_expired" : now >= grant.expiresAt ? "grant_expired"
      : now >= token.leaseExpiresAt ? "lease_expired"
      : (this.#mailboxes.get(grant.grantId) ?? []).some(message => message.type === "cancel") ? "cancelled" : null;
    if (gate) return this.#stopBeforeStart(grant, containerId, gate, "stopped");
    // From the invocation the command may be running. The lease and timeout run from here,
    // whatever the start acknowledgement, journaling or reporting do.
    const invokedAt = clock.now();
    const startCall = docker.start(containerId);
    return this.#supervise(grant, containerId, startCall, invokedAt, token.leaseExpiresAt, token.tokenId);
  }

  /**
   * Lease, cancel and timeout enforcement from the start invocation. Nothing
   * in this loop awaits a Docker acknowledgement, a journal write or a send.
   * The command's exit counts only when a wait reports it; a failed or
   * missing observation is unknown liveness, handled by stop-then-verify.
   */
  async #supervise(grant: Grant, containerId: string, startCall: Promise<void>, invokedAt: number, initialLease: number, tokenId: string) {
    const { clock, docker } = this.#options;
    let leaseExpiresAt = initialLease, stopReason: string | null = null;
    let started: boolean | null = null, waitDone = false, exitCode: number | null = null, waitFailed = false;
    void startCall.then(() => {
      started = true;
      void this.#journal(grant.grantId, { event: "started" });
      void this.#report(grant, "started", { containerId, tokenId });
      void docker.wait(containerId).then(code => { exitCode = code; }, () => { waitFailed = true; }).finally(() => { waitDone = true; });
    }, () => { started = false; });
    while (!waitDone) {
      for (const message of (this.#mailboxes.get(grant.grantId) ?? []).splice(0)) {
        if (message.type === "lease" && typeof message.body.leaseExpiresAt === "number") leaseExpiresAt = Math.max(leaseExpiresAt, message.body.leaseExpiresAt);
        if (message.type === "cancel") stopReason ??= "cancelled";
      }
      const now = clock.now();
      if (now >= leaseExpiresAt) stopReason ??= "lease_expired";
      if (now - invokedAt >= grant.effectiveTimeoutMs) stopReason ??= "timeout";
      if (started === false) stopReason ??= "broker_start_failed";
      if (stopReason) break;
      await clock.sleep(this.#options.pollMs ?? 20);
    }
    // Exit is known only from a successful wait. A rejected wait is not an exit: stop and verify.
    if (waitDone && !waitFailed) return this.#collect(grant, containerId, { stopReason: null, exitCode, waitFailed: false, livenessUnknown: false });
    return this.#stopAndCollect(grant, containerId, waitFailed ? "wait_failed" : stopReason!, waitFailed, invokedAt,
      () => waitDone && !waitFailed, () => ({ exitCode, waitFailed }));
  }

  /**
   * Stop by recorded ID with a bounded wait. Kill comes first and is retried
   * every second; journaling is not awaited, so a stuck journal cannot delay
   * a retry. Without an observed exit, liveness is unknown and teardown
   * decides whether the host blocks. Logs are read only after the stop.
   */
  async #stopAndCollect(grant: Grant, containerId: string, reason: string, unexpected: boolean, startedAt: number | null,
    exited: () => boolean = () => false, status: () => { exitCode: number | null; waitFailed: boolean } = () => ({ exitCode: null, waitFailed: false })) {
    const { clock, docker } = this.#options;
    const killedAt = clock.now();
    void this.#bounded(() => docker.kill(containerId), undefined);
    void this.#journal(grant.grantId, { event: "stop", reason });
    const deadline = killedAt + (this.#options.stopGraceMs ?? 10_000);
    let lastKill = killedAt;
    while (!exited() && clock.now() < deadline) {
      await clock.sleep(this.#options.pollMs ?? 20);
      if (clock.now() - lastKill >= 1_000) { lastKill = clock.now(); void this.#bounded(() => docker.kill(containerId), undefined); }
    }
    const seenExit = exited();
    const { exitCode, waitFailed } = status();
    return this.#collect(grant, containerId, { stopReason: reason, exitCode: seenExit ? exitCode : null,
      waitFailed: waitFailed || (unexpected && startedAt !== null && !seenExit), livenessUnknown: !seenExit && startedAt !== null });
  }

  async #collect(grant: Grant, containerId: string, input: { stopReason: string | null; exitCode: number | null; waitFailed: boolean; livenessUnknown: boolean }) {
    const capture = new OutputCapture();
    await this.#bounded(() => this.#options.docker.logs(containerId, capture), undefined);
    const output = capture.finish();
    await this.#journal(grant.grantId, { event: input.waitFailed ? "wait_failed" : "exited", exitCode: input.exitCode, stopReason: input.stopReason, livenessUnknown: input.livenessUnknown });
    const cleanup = await this.#teardown(grant, containerId, true);
    return this.#result(grant, { state: input.waitFailed ? "wait_failed" : input.stopReason ? "stopped" : "exited", containerId,
      exitCode: input.waitFailed ? null : input.exitCode, stopReason: input.stopReason, ...output, cleanup });
  }

  async #stopBeforeStart(grant: Grant, containerId: string, reason: string, state: "stopped" | "setup_failed") {
    await this.#journal(grant.grantId, { event: "not_started", reason });
    const cleanup = await this.#teardown(grant, containerId, false);
    return this.#result(grant, { state, containerId, stopReason: reason, cleanup });
  }

  /** Remove by recorded ID, then require authoritative absence of each owned resource. */
  async #teardown(grant: Pick<Grant, "grantId">, containerId: string, mayHaveRun: boolean): Promise<CleanupStatus> {
    const { docker, probe } = this.#options;
    await this.#journal(grant.grantId, { event: "intent_remove", containerId });
    const echoed = await this.#bounded(() => docker.remove(containerId), null as string | null);
    const container = await this.#bounded(() => docker.inspect(containerId).then(found => found === null ? "absent" : "present"), "unknown");
    const cgroup = await this.#bounded(() => probe.cgroupProcesses(containerId).then(count => count === 0 ? "absent" : count === null ? "unknown" : "present"), "unknown");
    const mounts = await this.#bounded(() => probe.mountsReferencing(containerId).then(count => count === 0 ? "absent" : count === null ? "unknown" : "present"), "unknown");
    const verified = echoed === containerId && container === "absent" && cgroup === "absent" && mounts === "absent";
    await this.#journal(grant.grantId, { event: "teardown", container, cgroup, mounts, echoed: echoed === containerId });
    if (verified) return { status: "verified", container, cgroup, mounts };
    const reason = echoed !== containerId ? "broker_remove_unconfirmed" : `broker_resource_not_absent:${[container !== "absent" && "container", cgroup !== "absent" && "cgroup", mounts !== "absent" && "mounts"].filter(Boolean).join(",")}`;
    // Processes may still run if the cgroup is not proven empty, or a started container is not proven gone.
    const blocksHost = cgroup !== "absent" || (mayHaveRun && container !== "absent");
    await this.#quarantine(grant, containerId, reason, blocksHost);
    return { status: "quarantined", container, cgroup, mounts, reason };
  }

  async #quarantine(grant: Pick<Grant, "grantId">, containerId: string | null, reason: string, blocksHost: boolean) {
    try { await this.#options.ledger.quarantine(grant.grantId, { reason, containerId, blocksHost }); } catch {
      // Without a durable record, block in memory; an unrecorded quarantine must not admit overlapping work.
      this.#hostBlocked ??= `broker_quarantine_unrecorded:${grant.grantId}`;
    }
  }

  async #result(grant: Grant, partial: Partial<BrokerResultBody> & Pick<BrokerResultBody, "state" | "containerId" | "cleanup">) {
    const empty = new OutputCapture().finish();
    const body: Omit<BrokerResultBody, "grantId"> = { exitCode: null, stopReason: null, output: empty.output, truncated: empty.truncated, outputSha256: empty.outputSha256, ...partial };
    const sent = await this.#report(grant, "result", body);
    await this.#journal(grant.grantId, { event: "result_sent", sent, state: body.state, cleanup: body.cleanup.status });
    if (body.cleanup.status === "verified") await this.#options.ledger.finish(grant.grantId).catch(() => {});
  }

  /**
   * Broker restart sweep. Unfinished grants are torn down only by their
   * recorded container ID. A damaged or unreadable history, or a create
   * intent with no recorded ID, stays quarantined and blocks the host.
   */
  async recover() {
    const { ledger, docker } = this.#options;
    const outcomes: Array<{ grantId: string; outcome: "verified" | "quarantined" | "finished" }> = [];
    for (const entry of await ledger.unfinished()) {
      try { outcomes.push(await this.#recoverOne(entry)); } catch {
        // One bad entry never aborts the sweep; it stays held.
        await this.#quarantine(entry, null, "broker_restart_recovery_failed", true);
        outcomes.push({ grantId: entry.grantId, outcome: "quarantined" });
      }
    }
    return outcomes;
  }

  async #recoverOne(entry: LedgerEntry): Promise<{ grantId: string; outcome: "verified" | "quarantined" | "finished" }> {
    const { ledger, docker } = this.#options;
    if (entry.quarantined) return { grantId: entry.grantId, outcome: "quarantined" };
    // Damaged, or not a consistent lifecycle (see ledger): never read as "never created".
    if (entry.damaged) {
      await this.#quarantine(entry, null, "broker_restart_journal_damaged", true);
      return { grantId: entry.grantId, outcome: "quarantined" };
    }
    const created = [...entry.events].reverse().find(event => event.event === "created");
    const intended = entry.events.some(event => event.event === "intent_create");
    const containerId = typeof created?.containerId === "string" && /^[a-f0-9]{64}$/.test(created.containerId) ? created.containerId : null;
    if (!containerId) {
      if (intended || created) {
        await this.#quarantine(entry, null, "broker_restart_create_ambiguous", true);
        return { grantId: entry.grantId, outcome: "quarantined" };
      }
      await this.#journal(entry.grantId, { event: "restart_never_created" });
      await ledger.finish(entry.grantId);
      return { grantId: entry.grantId, outcome: "finished" };
    }
    await this.#bounded(() => docker.kill(containerId), undefined);
    const cleanup = await this.#teardown(entry, containerId, true);
    if (cleanup.status === "verified") await ledger.finish(entry.grantId);
    return { grantId: entry.grantId, outcome: cleanup.status };
  }
}
