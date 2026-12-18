import path from "node:path";
import type { BrokerChannel } from "../channel.js";
import type { BrokerClock } from "../clock.js";
import { OutputCapture } from "../output.js";
import { BROKER_BOUNDS } from "../policy.js";
import { BROKER_ISSUER_PREFIX, CONTROL_ISSUER, parseGrant, SequenceGuard, signMessage, verifyMessage, type Envelope, type Grant, type KeyRing } from "../protocol.js";
import { effectiveConfigMismatches, type ContainerSpec, type ImagePins } from "./container.js";
import type { BrokerLedger } from "./ledger.js";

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

  constructor(options: BrokerHostOptions) {
    this.#options = options;
    this.#audience = `${BROKER_ISSUER_PREFIX}${options.hostId}`;
  }

  get admission() { return { active: this.#gate.active, queued: this.#gate.queued }; }
  get pending() { return [...this.#handlers.values()]; }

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
    await this.#options.ledger.journal(grant.grantId, { event: "rejected", code }, this.#options.clock.now());
    await this.#send(grant, "rejected", { code });
    await this.#options.ledger.finish(grant.grantId);
  }

  async #runGrant(envelope: Envelope) {
    const { clock, ledger, policy, probe } = this.#options;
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
    if (await probe.rootFsUsedPercent() >= BROKER_BOUNDS.rootFsRefusePercent) return this.#reject(grant, "broker_disk_pressure");
    const usage = await ledger.quarantineUsage();
    if (usage.operations >= BROKER_BOUNDS.quarantineOperations || usage.bytes >= BROKER_BOUNDS.quarantineBytes) return this.#reject(grant, "broker_quarantine_capacity");
    try {
      await this.#gate.acquire(grant.grantId, grant.companyId, Math.min(clock.now() + BROKER_BOUNDS.queueWaitMs, grant.expiresAt), clock, this.#options.pollMs ?? 20);
    } catch (error) { return this.#reject(grant, error instanceof Error ? error.message : "broker_admission_refused"); }
    try { await this.#execute(grant, vector); } finally { this.#gate.release(grant.grantId); }
  }

  async #execute(grant: Grant, vector: SealedVector) {
    const { clock, ledger, docker, policy } = this.#options;
    if (clock.now() >= grant.expiresAt) return this.#reject(grant, "broker_grant_expired");
    const spec: ContainerSpec = { grantId: grant.grantId, cidfile: path.join(this.#options.scratchRoot, `${grant.grantId}.cid`),
      seccompFile: this.#options.seccompFile, argv: vector.argv, cwd: vector.cwd, pins: policy.pins };
    await ledger.journal(grant.grantId, { event: "intent_create" }, clock.now());
    let containerId: string;
    try {
      containerId = await docker.create(spec);
      if (!/^[a-f0-9]{64}$/.test(containerId)) throw new DockerAmbiguousError("broker_cidfile_invalid");
    } catch (error) {
      if (error instanceof DockerAmbiguousError) {
        await this.#quarantine(grant, null, "broker_create_ambiguous");
        return this.#result(grant, { state: "setup_failed", containerId: null, stopReason: "broker_create_ambiguous",
          cleanup: { status: "quarantined", container: "unknown", cgroup: "unknown", mounts: "unknown", reason: "broker_create_ambiguous" } });
      }
      await ledger.journal(grant.grantId, { event: "create_refused" }, clock.now());
      return this.#result(grant, { state: "setup_failed", containerId: null, stopReason: "broker_create_failed",
        cleanup: { status: "verified", container: "absent", cgroup: "absent", mounts: "absent" } });
    }
    await ledger.journal(grant.grantId, { event: "created", containerId }, clock.now());
    const expected = { grantId: grant.grantId, argv: vector.argv, cwd: vector.cwd };
    const verifyConfig = async () => effectiveConfigMismatches(await docker.inspect(containerId), policy.pins, expected);
    let mismatches = await verifyConfig().catch(() => ["inspect_failed"]);
    if (mismatches.length) return this.#stopBeforeStart(grant, containerId, `broker_effective_config_mismatch:${mismatches.join(",")}`, "setup_failed");

    await this.#send(grant, "start_request", { containerId });
    const decision = await this.#next(grant.grantId, envelope => envelope.type === "cancel"
      || (envelope.type === "start_token" && envelope.body.containerId === containerId), grant.expiresAt);
    if (!decision) return this.#stopBeforeStart(grant, containerId, "grant_expired", "stopped");
    if (decision.type === "cancel") return this.#stopBeforeStart(grant, containerId, "cancelled", "stopped");
    const token = decision.body as { tokenId?: unknown; expiresAt?: unknown; leaseExpiresAt?: unknown };
    if (typeof token.tokenId !== "string" || typeof token.expiresAt !== "number" || typeof token.leaseExpiresAt !== "number"
      || clock.now() >= token.expiresAt || clock.now() >= grant.expiresAt) return this.#stopBeforeStart(grant, containerId, "start_token_expired", "stopped");
    if (!await ledger.consumeToken(grant.grantId, token.tokenId)) return this.#stopBeforeStart(grant, containerId, "start_token_reused", "stopped");
    // X06: verify the image ID and effective configuration again immediately before every start.
    mismatches = await verifyConfig().catch(() => ["inspect_failed"]);
    if (mismatches.length) return this.#stopBeforeStart(grant, containerId, `broker_effective_config_mismatch:${mismatches.join(",")}`, "setup_failed");

    await ledger.journal(grant.grantId, { event: "intent_start", tokenId: token.tokenId }, clock.now());
    try { await docker.start(containerId); } catch {
      return this.#stopBeforeStart(grant, containerId, "broker_start_failed", "setup_failed");
    }
    const startedAt = clock.now();
    await ledger.journal(grant.grantId, { event: "started" }, startedAt);
    await this.#send(grant, "started", { containerId, tokenId: token.tokenId });

    let leaseExpiresAt = token.leaseExpiresAt, stopReason: string | null = null, waitDone = false;
    let exitCode: number | null = null, waitFailed = false;
    const waiting = docker.wait(containerId).then(code => { exitCode = code; }, () => { waitFailed = true; }).finally(() => { waitDone = true; });
    while (!waitDone) {
      for (const message of (this.#mailboxes.get(grant.grantId) ?? []).splice(0)) {
        if (message.type === "lease" && typeof message.body.leaseExpiresAt === "number") leaseExpiresAt = Math.max(leaseExpiresAt, message.body.leaseExpiresAt);
        if (message.type === "cancel") stopReason ??= "cancelled";
      }
      const now = clock.now();
      if (now >= leaseExpiresAt) stopReason ??= "lease_expired";
      if (now - startedAt >= grant.effectiveTimeoutMs) stopReason ??= "timeout";
      if (stopReason) {
        await ledger.journal(grant.grantId, { event: "stop", reason: stopReason }, now);
        await docker.kill(containerId).catch(() => {});
        break;
      }
      await clock.sleep(this.#options.pollMs ?? 20);
    }
    await waiting;
    const capture = new OutputCapture();
    await docker.logs(containerId, capture).catch(() => {});
    const output = capture.finish();
    await ledger.journal(grant.grantId, { event: waitFailed ? "wait_failed" : "exited", exitCode, stopReason }, clock.now());
    const cleanup = await this.#teardown(grant, containerId);
    return this.#result(grant, { state: waitFailed ? "wait_failed" : stopReason ? "stopped" : "exited", containerId,
      exitCode: waitFailed ? null : exitCode, stopReason, ...output, cleanup });
  }

  async #stopBeforeStart(grant: Grant, containerId: string, reason: string, state: "stopped" | "setup_failed") {
    await this.#options.ledger.journal(grant.grantId, { event: "not_started", reason }, this.#options.clock.now());
    const cleanup = await this.#teardown(grant, containerId);
    return this.#result(grant, { state, containerId, stopReason: reason, cleanup });
  }

  /** Remove by recorded ID, then require authoritative absence of each owned resource. */
  async #teardown(grant: Grant, containerId: string): Promise<CleanupStatus> {
    const { docker, probe, ledger, clock } = this.#options;
    await ledger.journal(grant.grantId, { event: "intent_remove", containerId }, clock.now());
    let echoed: string | null = null;
    try { echoed = await docker.remove(containerId); } catch { /* checked below */ }
    const container = await docker.inspect(containerId).then(found => found === null ? "absent" : "present", () => "unknown");
    const cgroup = await probe.cgroupProcesses(containerId).then(count => count === 0 ? "absent" : count === null ? "unknown" : "present", () => "unknown");
    const mounts = await probe.mountsReferencing(containerId).then(count => count === 0 ? "absent" : count === null ? "unknown" : "present", () => "unknown");
    const verified = echoed === containerId && container === "absent" && cgroup === "absent" && mounts === "absent";
    await ledger.journal(grant.grantId, { event: "teardown", container, cgroup, mounts, echoed: echoed === containerId }, clock.now());
    if (verified) return { status: "verified", container, cgroup, mounts };
    const reason = echoed !== containerId ? "broker_remove_unconfirmed" : `broker_resource_not_absent:${[container !== "absent" && "container", cgroup !== "absent" && "cgroup", mounts !== "absent" && "mounts"].filter(Boolean).join(",")}`;
    await this.#quarantine(grant, containerId, reason);
    return { status: "quarantined", container, cgroup, mounts, reason };
  }

  async #quarantine(grant: Pick<Grant, "grantId">, containerId: string | null, reason: string) {
    // Evidence is the journal itself; its size is counted against the cap.
    await this.#options.ledger.quarantine(grant.grantId, { reason, containerId, bytes: 64 * 1024 });
  }

  async #result(grant: Grant, partial: Partial<BrokerResultBody> & Pick<BrokerResultBody, "state" | "containerId" | "cleanup">) {
    const empty = new OutputCapture().finish();
    const body: Omit<BrokerResultBody, "grantId"> = { exitCode: null, stopReason: null, output: empty.output, truncated: empty.truncated, outputSha256: empty.outputSha256, ...partial };
    await this.#send(grant, "result", body);
    await this.#options.ledger.journal(grant.grantId, { event: "result_sent", state: body.state, cleanup: body.cleanup.status }, this.#options.clock.now());
    if (body.cleanup.status === "verified") await this.#options.ledger.finish(grant.grantId);
  }

  /**
   * Broker restart sweep. Unfinished grants are torn down only by their
   * recorded container ID; with no recorded ID after a create intent, or any
   * failed absence check, the grant stays quarantined.
   */
  async recover() {
    const { ledger, clock } = this.#options;
    const outcomes: Array<{ grantId: string; outcome: "verified" | "quarantined" | "finished" }> = [];
    for (const entry of await ledger.unfinished()) {
      if (entry.quarantined) { outcomes.push({ grantId: entry.grantId, outcome: "quarantined" }); continue; }
      const created = [...entry.events].reverse().find(event => event.event === "created");
      const intended = entry.events.some(event => event.event === "intent_create");
      const containerId = typeof created?.containerId === "string" ? created.containerId : null;
      if (!containerId) {
        if (intended) { await this.#quarantine(entry, null, "broker_restart_create_ambiguous"); outcomes.push({ grantId: entry.grantId, outcome: "quarantined" }); }
        else { await ledger.journal(entry.grantId, { event: "restart_never_created" }, clock.now()); await ledger.finish(entry.grantId); outcomes.push({ grantId: entry.grantId, outcome: "finished" }); }
        continue;
      }
      await this.#options.docker.kill(containerId).catch(() => {});
      const cleanup = await this.#teardown({ grantId: entry.grantId } as Grant, containerId);
      if (cleanup.status === "verified") await ledger.finish(entry.grantId);
      outcomes.push({ grantId: entry.grantId, outcome: cleanup.status });
    }
    return outcomes;
  }
}
