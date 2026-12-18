import { createHash } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { brokerWorld, keyPair, ManualClock, SECCOMP_JSON, type BrokerWorld, type FakeDockerFaults } from "../../__fixtures__/workspace-command-broker.js";
import { BROKER_BOUNDS } from "../policy.js";
import { BROKER_ISSUER_PREFIX, CONTROL_ISSUER, keyRing, newGrantId, signMessage, verifyMessage, type Envelope, type Grant, type KeyRing } from "../protocol.js";
import { containerCreateArgs, effectiveConfigMismatches, mountsReferencing } from "./container.js";
import { FileBrokerLedger, type BrokerLedger } from "./ledger.js";
import { BrokerHost } from "./broker.js";

const worlds: BrokerWorld[] = [];
afterEach(async () => {
  await Promise.all(worlds.splice(0).map(async world => {
    await Promise.all(world.host.pending);
    await rm(world.ledgerRoot, { recursive: true, force: true, maxRetries: 5 });
  }));
});
const world = async (options: Parameters<typeof brokerWorld>[0] = {}) => { const created = await brokerWorld(options); worlds.push(created); return created; };

function grantFor(w: BrokerWorld, overrides: Partial<Grant> = {}): Grant {
  const vector = w.policy.vectors.get("hello")!;
  return { grantId: newGrantId(), version: 1, companyId: "company-a", issueId: "issue-a", agentId: "agent-a", runId: "run-a",
    callKeyDigest: "c".repeat(64), workspaceKey: "d".repeat(64), workspaceGeneration: 1, vectorId: "hello", vectorDigest: vector.digest,
    policyDigest: w.policy.digest, manifestRootDigest: w.policy.image.manifestRootDigest, imageId: w.policy.image.imageId,
    effectiveTimeoutMs: vector.timeoutMs, notBefore: w.clock.now(), expiresAt: w.clock.now() + BROKER_BOUNDS.grantTtlMs, ...overrides };
}

/** A scripted control plane: sends signed messages and reads verified broker replies. */
function controlFor(w: BrokerWorld, ring: KeyRing = w.controlRing) {
  const seq = new Map<string, number>();
  const inbox: Envelope[] = [];
  return {
    inbox,
    async send(grant: Grant, type: string, body: Record<string, unknown>, options: { seq?: number; audience?: string } = {}) {
      const next = options.seq ?? (seq.get(grant.grantId) ?? 0) + 1;
      seq.set(grant.grantId, next);
      await w.control.send(signMessage(ring, { type, direction: "control_to_broker", issuer: CONTROL_ISSUER, audience: options.audience ?? `${BROKER_ISSUER_PREFIX}host-1`,
        companyId: grant.companyId, runId: grant.runId, grantId: grant.grantId, seq: next, issuedAt: w.clock.now(), body: { grantId: grant.grantId, ...body } }));
    },
    async read() {
      for (const raw of await w.control.receive()) inbox.push(verifyMessage(w.controlRing, raw, { direction: "broker_to_control", issuer: `${BROKER_ISSUER_PREFIX}host-1`, audience: CONTROL_ISSUER, now: w.clock.now() }));
      return inbox;
    },
    async until(type: string, grantId: string, limit = 4000) {
      for (let i = 0; i < limit; i++) {
        await w.host.tick(); await this.read();
        const found = inbox.find(message => message.type === type && message.grantId === grantId);
        if (found) return found;
        await w.clock.sleep(5);
      }
      throw new Error(`no ${type}`);
    },
  };
}

/** Runs one grant through start with an immediate start token. */
async function runToResult(w: BrokerWorld, grant: Grant, options: { tokenDelayMs?: number; renew?: boolean; tokenTtlMs?: number } = {}) {
  const control = controlFor(w);
  await control.send(grant, "grant", { ...grant });
  const request = await control.until("start_request", grant.grantId);
  if (options.tokenDelayMs) w.clock.sleep(0).then(() => (w.clock as ManualClock).advance(options.tokenDelayMs!));
  await control.send(grant, "start_token", { containerId: request.body.containerId, tokenId: "e".repeat(32),
    expiresAt: w.clock.now() + (options.tokenTtlMs ?? BROKER_BOUNDS.startTokenTtlMs), leaseExpiresAt: w.clock.now() + BROKER_BOUNDS.leaseMs });
  return { control, result: await control.until("result", grant.grantId), request };
}

describe("broker admission before create (proposal tests 1, X02)", () => {
  it.each([
    ["expired grant", (w: BrokerWorld) => grantFor(w, { expiresAt: w.clock.now() - 1 }), "broker_grant_expired"],
    ["not yet valid", (w: BrokerWorld) => grantFor(w, { notBefore: w.clock.now() + 60_000 }), "broker_grant_not_yet_valid"],
    ["vector digest", (w: BrokerWorld) => grantFor(w, { vectorDigest: "0".repeat(64) }), "broker_vector_mismatch"],
    ["unknown vector", (w: BrokerWorld) => grantFor(w, { vectorId: "other" }), "broker_vector_mismatch"],
    ["policy digest", (w: BrokerWorld) => grantFor(w, { policyDigest: "0".repeat(64) }), "broker_policy_mismatch"],
    ["manifest root", (w: BrokerWorld) => grantFor(w, { manifestRootDigest: "0".repeat(64) }), "broker_image_pin_mismatch"],
    ["image ID", (w: BrokerWorld) => grantFor(w, { imageId: `sha256:${"b".repeat(64)}` }), "broker_image_pin_mismatch"],
    ["timeout", (w: BrokerWorld) => grantFor(w, { effectiveTimeoutMs: 120_000 }), "broker_timeout_mismatch"],
  ])("rejects %s with no create", async (_name, make, code) => {
    const w = await world();
    const grant = make(w), control = controlFor(w);
    await control.send(grant, "grant", { ...grant });
    expect((await control.until("rejected", grant.grantId)).body.code).toBe(code);
    expect(w.docker.created()).toBe(0);
  });

  it("ignores forged, misaddressed, wrong-key and replayed grants, and creates at most once for duplicate deliveries", async () => {
    const w = await world();
    const grant = grantFor(w), control = controlFor(w);
    await control.send(grant, "grant", { ...grant }, { audience: `${BROKER_ISSUER_PREFIX}host-2` });
    const forger = controlFor(w, keyRing({ signer: { generation: 1, privateKeyPem: keyPair().privateKeyPem }, verifiers: [] }));
    await forger.send(grant, "grant", { ...grant }, { seq: 5 });
    for (let i = 0; i < 5; i++) { await w.host.tick(); await w.clock.sleep(5); }
    expect(w.docker.created()).toBe(0);
    // Two deliveries of one authentic grant (a resend and a concurrent copy) create once.
    await control.send(grant, "grant", { ...grant }, { seq: 10 });
    await control.send(grant, "grant", { ...grant }, { seq: 11 });
    await control.until("start_request", grant.grantId);
    await control.send(grant, "cancel", { reason: "test" });
    await control.until("result", grant.grantId);
    // A replay after completion (fresh sequence) is refused by the durable nonce ledger, silently.
    await control.send(grant, "grant", { ...grant }, { seq: 20 });
    for (let i = 0; i < 5; i++) { await w.host.tick(); await w.clock.sleep(5); }
    expect(w.docker.created()).toBe(1);
    expect(control.inbox.filter(message => message.type === "rejected")).toEqual([]);
  });

  it("refuses at disk pressure, a full quarantine and a full queue, without evicting", async () => {
    const w = await world();
    w.probe.diskPercent = BROKER_BOUNDS.rootFsRefusePercent;
    const control = controlFor(w), first = grantFor(w);
    await control.send(first, "grant", { ...first });
    expect((await control.until("rejected", first.grantId)).body.code).toBe("broker_disk_pressure");
    w.probe.diskPercent = 10;
    const ledger = await FileBrokerLedger.open(w.ledgerRoot);
    for (let i = 0; i < BROKER_BOUNDS.quarantineOperations; i++) await ledger.quarantine(newGrantId(), { reason: "test", containerId: null, blocksHost: false });
    const second = grantFor(w);
    await control.send(second, "grant", { ...second });
    expect((await control.until("rejected", second.grantId)).body.code).toBe("broker_quarantine_capacity");
    expect((await ledger.quarantineUsage()).operations).toBe(BROKER_BOUNDS.quarantineOperations);
    expect(w.docker.created()).toBe(0);
  });

  it("runs one operation per host, queues at most four, and refuses the next", async () => {
    const w = await world();
    const control = controlFor(w), grants = Array.from({ length: 6 }, () => grantFor(w));
    for (const grant of grants) await control.send(grant, "grant", { ...grant });
    let admission = w.host.admission;
    for (let i = 0; i < 50 && !(control.inbox.some(message => message.type === "start_request") && control.inbox.some(message => message.type === "rejected")); i++) {
      await w.host.tick(); await control.read(); admission = w.host.admission; await new Promise(resolve => setTimeout(resolve, 2));
    }
    expect(control.inbox.filter(message => message.type === "start_request")).toHaveLength(1);
    expect(control.inbox.filter(message => message.type === "rejected").map(message => message.body.code)).toEqual(["broker_host_queue_full"]);
    expect(admission).toEqual({ active: 1, queued: 4 });
    expect(w.docker.created()).toBe(1);
  });
});

describe("broker start and lifecycle (X02, X06, X07, proposal tests 9-14)", () => {
  it("starts only with a matching unexpired single-use token and reports a verified teardown", async () => {
    const w = await world();
    const grant = grantFor(w);
    const { result, request } = await runToResult(w, grant);
    expect(result.body).toMatchObject({ state: "exited", exitCode: 0, stopReason: null, output: "hello\n", cleanup: { status: "verified", container: "absent", cgroup: "absent", mounts: "absent" } });
    expect(w.docker.started()).toBe(1);
    expect(w.docker.containers.has(String(request.body.containerId))).toBe(false);
  });

  it("refuses start after token expiry and after grant expiry, and tears down the created container", async () => {
    const w = await world();
    const grant = grantFor(w);
    const { result } = await runToResult(w, grant, { tokenTtlMs: -1 });
    expect(result.body).toMatchObject({ state: "stopped", stopReason: "start_token_expired", cleanup: { status: "verified" } });
    const late = grantFor(w, { expiresAt: w.clock.now() + 200 });
    const control = controlFor(w);
    await control.send(late, "grant", { ...late });
    await control.until("start_request", late.grantId);
    (w.clock as ManualClock).advance(1000); // expiry during staging, before any token
    expect((await control.until("result", late.grantId)).body).toMatchObject({ state: "stopped", stopReason: "grant_expired", cleanup: { status: "verified" } });
    expect(w.docker.started()).toBe(0);
  });

  it("refuses a reused start token and a cancel before start", async () => {
    const w = await world();
    const grant = grantFor(w), control = controlFor(w);
    await control.send(grant, "grant", { ...grant });
    const request = await control.until("start_request", grant.grantId);
    await control.send(grant, "cancel", { reason: "revoked" });
    await control.send(grant, "start_token", { containerId: request.body.containerId, tokenId: "e".repeat(32), expiresAt: w.clock.now() + 2000, leaseExpiresAt: w.clock.now() + 3000 });
    expect((await control.until("result", grant.grantId)).body).toMatchObject({ state: "stopped", stopReason: "cancelled" });
    expect(w.docker.started()).toBe(0);
    const ledger = await FileBrokerLedger.open(w.ledgerRoot);
    const again = grantFor(w);
    await ledger.consumeToken(again.grantId, "f".repeat(32));
    const control2 = controlFor(w);
    await control2.send(again, "grant", { ...again });
    const request2 = await control2.until("start_request", again.grantId);
    await control2.send(again, "start_token", { containerId: request2.body.containerId, tokenId: "f".repeat(32), expiresAt: w.clock.now() + 2000, leaseExpiresAt: w.clock.now() + 3000 });
    expect((await control2.until("result", again.grantId)).body).toMatchObject({ state: "stopped", stopReason: "start_token_reused" });
    expect(w.docker.started()).toBe(0);
  });

  it.each([
    ["an added bind mount", (inspect: Record<string, any>) => { inspect.HostConfig.Binds = ["/home:/home"]; }, "mounts"],
    ["a different image", (inspect: Record<string, any>) => { inspect.Image = `sha256:${"9".repeat(64)}`; }, "image_id"],
    ["writable root", (inspect: Record<string, any>) => { inspect.HostConfig.ReadonlyRootfs = false; }, "read_only"],
    ["missing no-new-privileges", (inspect: Record<string, any>) => { inspect.HostConfig.SecurityOpt = inspect.HostConfig.SecurityOpt.filter((o: string) => o !== "no-new-privileges"); }, "no_new_privileges"],
    ["a different seccomp profile", (inspect: Record<string, any>) => { inspect.HostConfig.SecurityOpt = [...inspect.HostConfig.SecurityOpt.filter((o: string) => !o.startsWith("seccomp=")), "seccomp=unconfined"]; }, "seccomp"],
    ["another AppArmor profile", (inspect: Record<string, any>) => { inspect.AppArmorProfile = "unconfined"; }, "apparmor"],
    ["root user", (inspect: Record<string, any>) => { inspect.Config.User = "0:0"; }, "user"],
    ["an inherited variable", (inspect: Record<string, any>) => { inspect.Config.Env.push("PAPERCLIP_API_KEY=x"); }, "environment"],
  ])("refuses start on %s, before or right before start", async (_name, tamper, code) => {
    for (const after of [0, 1]) {
      const w = await world({ faults: { tamper, tamperAfterCreateCalls: after } });
      const grant = grantFor(w);
      const result = after === 0
        ? await (async () => { const c = controlFor(w); await c.send(grant, "grant", { ...grant }); return c.until("result", grant.grantId); })()
        : (await runToResult(w, grant)).result;
      expect(result.body.state).toBe("setup_failed");
      expect(String(result.body.stopReason)).toContain(code);
      expect(w.docker.started()).toBe(0);
    }
  });

  it.each([
    ["timeout", { runMs: 60_000 }, {}, "timeout"],
    ["lease expiry with no renewal", { runMs: 60_000 }, {}, "lease_expired"],
  ] as Array<[string, FakeDockerFaults, object, string]>)("stops on %s and verifies teardown", async (name, faults, _unused, reason) => {
    const vectors = name === "timeout" ? [{ vectorId: "hello", argv: ["/bin/sh", "/work/bin/hello.sh"], timeoutMs: 1000 }] : undefined;
    const w = await world({ faults, vectors });
    const grant = grantFor(w);
    const control = controlFor(w);
    await control.send(grant, "grant", { ...grant });
    const request = await control.until("start_request", grant.grantId);
    const lease = name === "timeout" ? w.clock.now() + 60_000 : w.clock.now() + BROKER_BOUNDS.leaseMs;
    await control.send(grant, "start_token", { containerId: request.body.containerId, tokenId: "e".repeat(32), expiresAt: w.clock.now() + 2000, leaseExpiresAt: lease });
    const started = await control.until("started", grant.grantId);
    const result = await control.until("result", grant.grantId);
    expect(result.body).toMatchObject({ state: "stopped", stopReason: reason, cleanup: { status: "verified" } });
    const kill = w.docker.calls.find(call => call.op === "kill")!;
    // Lease-bounded stop: the kill lands within one broker poll after expiry.
    if (reason === "lease_expired") expect(kill.at - lease).toBeLessThanOrEqual(50);
    expect(started.body.tokenId).toBe("e".repeat(32));
  });

  it("reports a failed wait as wait_failed, never as a command exit", async () => {
    const w = await world({ faults: { waitFails: true, exitCode: 0 } });
    const { result } = await runToResult(w, grantFor(w));
    expect(result.body).toMatchObject({ state: "wait_failed", exitCode: null });
  });

  it("retains an ambiguous create and never deletes by name", async () => {
    const w = await world({ faults: { createAmbiguous: true } });
    const grant = grantFor(w), control = controlFor(w);
    await control.send(grant, "grant", { ...grant });
    expect((await control.until("result", grant.grantId)).body).toMatchObject({ state: "setup_failed", containerId: null, cleanup: { status: "quarantined", reason: "broker_create_ambiguous" } });
    expect(w.docker.calls.filter(call => call.op === "remove")).toEqual([]);
  });

  it.each([
    ["remove fails (daemon unreachable)", { removeThrows: true }, "broker_remove_unconfirmed"],
    ["container survives remove", { survivesRemove: true }, "container"],
  ] as Array<[string, FakeDockerFaults, string]>)("quarantines when %s", async (_name, faults, reason) => {
    const w = await world({ faults });
    const { result } = await runToResult(w, grantFor(w));
    expect(result.body.cleanup).toMatchObject({ status: "quarantined" });
    expect(String((result.body.cleanup as Record<string, unknown>).reason)).toContain(reason);
  });

  it("quarantines a lingering mount or an undeterminable cgroup", async () => {
    for (const fault of ["mount", "cgroup"] as const) {
      const w = await world();
      const grant = grantFor(w), control = controlFor(w);
      await control.send(grant, "grant", { ...grant });
      const request = await control.until("start_request", grant.grantId);
      if (fault === "mount") w.probe.lingeringMounts.add(String(request.body.containerId)); else w.probe.unknownCgroup = true;
      await control.send(grant, "start_token", { containerId: request.body.containerId, tokenId: "e".repeat(32), expiresAt: w.clock.now() + 2000, leaseExpiresAt: w.clock.now() + 3000 });
      const result = await control.until("result", grant.grantId);
      expect(result.body.cleanup).toMatchObject({ status: "quarantined", [fault === "mount" ? "mounts" : "cgroup"]: fault === "mount" ? "present" : "unknown" });
      expect((await (await FileBrokerLedger.open(w.ledgerRoot)).quarantineUsage()).operations).toBe(1);
    }
  });

  it("sweeps unfinished grants on broker restart by recorded ID only", async () => {
    const w = await world();
    const grant = grantFor(w), control = controlFor(w);
    await control.send(grant, "grant", { ...grant });
    const request = await control.until("start_request", grant.grantId);
    const containerId = String(request.body.containerId);
    // Broker restarts here: a new host instance over the same ledger and daemon.
    const restarted = new BrokerHost({ hostId: "host-1", channel: w.brokerChannel, ring: w.brokerRing, ledger: await FileBrokerLedger.open(w.ledgerRoot),
      docker: w.docker, probe: w.probe, clock: w.clock, policy: { digest: w.policy.digest, pins: { ...w.policy.image }, vectors: w.policy.vectors },
      seccompFile: "/s.json", scratchRoot: w.ledgerRoot });
    const ambiguous = newGrantId();
    const ledger = await FileBrokerLedger.open(w.ledgerRoot);
    await ledger.reserve(ambiguous, "company-a");
    await ledger.journal(ambiguous, { event: "intent_create" }, w.clock.now());
    const outcomes = await restarted.recover();
    expect(outcomes).toEqual(expect.arrayContaining([{ grantId: grant.grantId, outcome: "verified" }, { grantId: ambiguous, outcome: "quarantined" }]));
    expect(w.docker.containers.has(containerId)).toBe(false);
    expect(w.docker.calls.filter(call => call.op === "remove").map(call => call.id)).toEqual([containerId]);
  });
});

describe("container definition (O4)", () => {
  it("builds a flat no-mount container and verifies its effective configuration", () => {
    const pins = { imageId: `sha256:${"a".repeat(64)}`, manifestRootDigest: "b".repeat(64), seccompDigest: createHash("sha256").update(SECCOMP_JSON).digest("hex"), apparmorProfile: "paperclip-command", user: "1000:1000" };
    const args = containerCreateArgs({ grantId: "0".repeat(32), cidfile: "/run/x.cid", seccompFile: "/s.json", argv: ["/bin/sh", "-c", "true"], cwd: "/work", pins });
    for (const flag of ["--read-only", "no-new-privileges", "--cap-drop", "--init"]) expect(args).toContain(flag);
    expect(args.join(" ")).toContain("--network none");
    expect(args.join(" ")).toContain("--pids-limit 40 --memory 384m --memory-swap 384m --cpus 1");
    expect(args.some(arg => ["-v", "--volume", "--mount", "--privileged", "--cap-add"].includes(arg))).toBe(false);
    expect(args.filter(arg => arg === "--env")).toHaveLength(4);
    expect(effectiveConfigMismatches({}, pins, { grantId: "0".repeat(32), argv: ["/bin/sh"], cwd: "/work" })).toContain("image_id");
    expect(mountsReferencing(`1 2 0:1 / /var/lib/docker/overlay2/${"c".repeat(64)}/merged rw\n3 4 0:2 / /proc rw`, "c".repeat(64))).toBe(1);
    expect(() => mountsReferencing("", "short")).toThrow("broker_container_id_invalid");
  });
});

describe("Security Reviewer blockers on ede7f4d3 (OSA-996 round 1)", () => {
  /** Runs to the start_request, then sends a token whose expiry and lease the caller chooses. */
  async function startWith(w: BrokerWorld, token: { ttlMs: number; leaseMs: number }) {
    const grant = grantFor(w), control = controlFor(w);
    await control.send(grant, "grant", { ...grant });
    const request = await control.until("start_request", grant.grantId);
    await control.send(grant, "start_token", { containerId: request.body.containerId, tokenId: "e".repeat(32),
      expiresAt: w.clock.now() + token.ttlMs, leaseExpiresAt: w.clock.now() + token.leaseMs });
    return { grant, control, result: await control.until("result", grant.grantId) };
  }

  describe("1. start is gated immediately before docker start", () => {
    it("refuses when time elapses past token expiry during the final inspect", async () => {
      let w!: BrokerWorld;
      w = await world({ faults: { onInspect: count => { if (count === 2) (w.clock as ManualClock).advance(BROKER_BOUNDS.startTokenTtlMs + 1); } } });
      const { result } = await startWith(w, { ttlMs: BROKER_BOUNDS.startTokenTtlMs, leaseMs: BROKER_BOUNDS.leaseMs });
      expect(result.body).toMatchObject({ state: "stopped", stopReason: "start_token_expired", cleanup: { status: "verified" } });
      expect(w.docker.started()).toBe(0);
    });

    it("refuses a valid token whose lease is shorter than the token, and a lease that ends during the final inspect", async () => {
      const w = await world();
      const { result } = await startWith(w, { ttlMs: 2000, leaseMs: 1000 });
      expect(result.body).toMatchObject({ state: "stopped", stopReason: "start_token_outlives_lease" });
      let v!: BrokerWorld;
      v = await world({ faults: { onInspect: count => { if (count === 2) (v.clock as ManualClock).advance(1500); } } });
      const second = await startWith(v, { ttlMs: 1000, leaseMs: 1000 });
      expect(second.result.body).toMatchObject({ state: "stopped", stopReason: "start_token_expired" });
      expect(w.docker.started() + v.docker.started()).toBe(0);
    });

    it("refuses when a cancel arrives during the final inspect", async () => {
      let w!: BrokerWorld, grant!: Grant, control!: ReturnType<typeof controlFor>;
      w = await world({ faults: { onInspect: async count => { if (count === 2) { await control.send(grant, "cancel", { reason: "revoked" }); await w.host.tick(); } } } });
      grant = grantFor(w); control = controlFor(w);
      await control.send(grant, "grant", { ...grant });
      const request = await control.until("start_request", grant.grantId);
      await control.send(grant, "start_token", { containerId: request.body.containerId, tokenId: "e".repeat(32), expiresAt: w.clock.now() + 2000, leaseExpiresAt: w.clock.now() + 3000 });
      expect((await control.until("result", grant.grantId)).body).toMatchObject({ state: "stopped", stopReason: "cancelled" });
      expect(w.docker.started()).toBe(0);
    });
  });

  describe("2. supervision does not depend on reporting", () => {
    it("still enforces the lease and tears down when the started report fails", async () => {
      const w = await world({ faults: { runMs: 60_000 } });
      const send = w.brokerChannel.send.bind(w.brokerChannel);
      w.brokerChannel.send = async message => { if (message.envelope.type === "started") throw new Error("spool full"); return send(message); };
      const { result } = await startWith(w, { ttlMs: 2000, leaseMs: 3000 });
      expect(result.body).toMatchObject({ state: "stopped", stopReason: "lease_expired", cleanup: { status: "verified" } });
      expect(w.docker.calls.map(call => call.op)).toEqual(["create", "start", "kill", "logs", "remove"]);
      await Promise.all(w.host.pending);
      expect(w.host.admission).toEqual({ active: 0, queued: 0 });
    });

    it("kills and tears down when the started and stop journal writes fail", async () => {
      const w = await world({ faults: { runMs: 60_000 }, wrapLedger: ledger => ({ ...bind(ledger),
        journal: async (grantId, event, at) => { if (["started", "stop"].includes(String(event.event))) throw new Error("disk"); return ledger.journal(grantId, event, at); } }) });
      const { result } = await startWith(w, { ttlMs: 2000, leaseMs: 3000 });
      expect(result.body).toMatchObject({ state: "stopped", stopReason: "lease_expired", cleanup: { status: "verified" } });
      expect(w.docker.calls.filter(call => call.op === "kill")).toHaveLength(1);
    });

    it("bounds an unresponsive wait, and blocks the host when the command cannot be shown gone", async () => {
      const w = await world({ faults: { waitHangs: true, killIgnored: true, removeThrows: true }, stopGraceMs: 3000 });
      const { result } = await startWith(w, { ttlMs: 2000, leaseMs: 3000 });
      expect(result.body).toMatchObject({ state: "stopped", stopReason: "lease_expired", cleanup: { status: "quarantined", cgroup: "present" } });
      expect(w.docker.calls.filter(call => call.op === "kill").length).toBeGreaterThan(1);
      expect((await (await FileBrokerLedger.open(w.ledgerRoot)).quarantineUsage()).blocking).toBe(1);
      const next = grantFor(w), control = controlFor(w);
      await control.send(next, "grant", { ...next });
      expect((await control.until("rejected", next.grantId)).body.code).toBe("broker_host_liveness_unknown");
      expect(w.docker.created()).toBe(1);
    });

    it("blocks the host in memory when a blocking quarantine cannot be recorded", async () => {
      const w = await world({ faults: { waitHangs: true, killIgnored: true, removeThrows: true }, stopGraceMs: 3000,
        wrapLedger: ledger => ({ ...bind(ledger), quarantine: async () => { throw new Error("disk"); } }) });
      await startWith(w, { ttlMs: 2000, leaseMs: 3000 });
      expect(w.host.hostBlocked).toMatch(/^broker_quarantine_unrecorded:/);
    });
  });

  describe("4. recovery never reads damage as never-created", () => {
    async function reserved(w: BrokerWorld, journal: string | "directory" | null) {
      const ledger = await FileBrokerLedger.open(w.ledgerRoot), grantId = newGrantId();
      await ledger.reserve(grantId, "company-a");
      const file = path.join(w.ledgerRoot, "journal", `${grantId}.jsonl`);
      if (journal === "directory") await mkdir(file); else if (journal !== null) await writeFile(file, journal);
      return grantId;
    }
    it("quarantines an unreadable journal, a corrupt create history and a cut-short write, and finishes only a truly empty one", async () => {
      const w = await world();
      const unreadable = await reserved(w, "directory");
      const corrupt = await reserved(w, `${JSON.stringify({ event: "intent_create", at: 1 })}\nnot json\n`);
      const cutShort = await reserved(w, `${JSON.stringify({ event: "intent_create", at: 1 })}\n{"event":"created","containerId":"ab`);
      const empty = await reserved(w, null);
      const outcomes = await w.host.recover();
      expect(outcomes).toEqual(expect.arrayContaining([
        { grantId: unreadable, outcome: "quarantined" }, { grantId: corrupt, outcome: "quarantined" },
        { grantId: cutShort, outcome: "quarantined" }, { grantId: empty, outcome: "finished" }]));
      expect(w.docker.calls).toEqual([]);
      const usage = await (await FileBrokerLedger.open(w.ledgerRoot)).quarantineUsage();
      expect(usage).toMatchObject({ operations: 3, blocking: 3 });
      expect(usage.bytes).toBeGreaterThan(0);
      expect((await w.host.recover()).filter(outcome => outcome.outcome !== "quarantined")).toEqual([]);
    });
  });
});

/** Copies a ledger's methods so a test can override one of them. */
function bind(ledger: BrokerLedger): BrokerLedger {
  return { reserve: ledger.reserve.bind(ledger), consumeToken: ledger.consumeToken.bind(ledger), journal: ledger.journal.bind(ledger),
    quarantine: ledger.quarantine.bind(ledger), quarantineUsage: ledger.quarantineUsage.bind(ledger), finish: ledger.finish.bind(ledger), unfinished: ledger.unfinished.bind(ledger) };
}

describe("Security Reviewer blockers on ff5d4a5d (OSA-996 round 2)", () => {
  async function startWith(w: BrokerWorld, token: { ttlMs: number; leaseMs: number } = { ttlMs: 2000, leaseMs: BROKER_BOUNDS.leaseMs }) {
    const grant = grantFor(w), control = controlFor(w);
    await control.send(grant, "grant", { ...grant });
    const request = await control.until("start_request", grant.grantId);
    const lease = w.clock.now() + token.leaseMs;
    await control.send(grant, "start_token", { containerId: request.body.containerId, tokenId: "e".repeat(32), expiresAt: w.clock.now() + token.ttlMs, leaseExpiresAt: lease });
    return { grant, control, lease, result: await control.until("result", grant.grantId) };
  }
  const never = <T>() => new Promise<T>(() => {});
  const blockingQuarantines = async (w: BrokerWorld) => (await (await FileBrokerLedger.open(w.ledgerRoot)).quarantineUsage()).blocking;

  describe("1. lease enforcement starts at the start invocation", () => {
    it("kills at lease expiry while the start acknowledgement never arrives", async () => {
      const w = await world({ faults: { runMs: 60_000, startAck: never() }, portTimeoutMs: 50 });
      const { lease, result } = await startWith(w);
      const start = w.docker.calls.find(call => call.op === "start")!, kill = w.docker.calls.find(call => call.op === "kill")!;
      expect(kill.at).toBeGreaterThanOrEqual(lease);
      expect(kill.at - lease).toBeLessThanOrEqual(50);
      expect(kill.at - start.at).toBeLessThanOrEqual(BROKER_BOUNDS.leaseMs + 50);
      expect(result.body).toMatchObject({ state: "stopped", stopReason: "lease_expired" });
      expect(w.brokerChannel.sent.map(message => message.envelope.type)).not.toContain("started");
    });

    it("keeps enforcing and retrying kill when the started send and the started and stop journal writes never settle", async () => {
      const w = await world({ faults: { runMs: 60_000, killIgnored: true, removeThrows: true }, portTimeoutMs: 50, stopGraceMs: 3000,
        wrapLedger: ledger => ({ ...bind(ledger), journal: (grantId, event, at) => ["started", "stop"].includes(String(event.event)) ? never() : ledger.journal(grantId, event, at) }) });
      const send = w.brokerChannel.send.bind(w.brokerChannel);
      w.brokerChannel.send = message => message.envelope.type === "started" ? never() : send(message);
      const { lease, result } = await startWith(w);
      const kills = w.docker.calls.filter(call => call.op === "kill");
      expect(kills[0]!.at - lease).toBeLessThanOrEqual(50);
      expect(kills.length).toBeGreaterThanOrEqual(3);
      for (const [index, kill] of kills.slice(1).entries()) expect(kill.at - kills[index]!.at).toBeLessThanOrEqual(1100);
      // Liveness unknown and removal failed: ownership is retained and the host refuses new work.
      expect(result.body).toMatchObject({ state: "stopped", stopReason: "lease_expired", cleanup: { status: "quarantined", cgroup: "present" } });
      expect(await blockingQuarantines(w)).toBe(1);
    });
  });

  describe("2. a failed wait is unknown liveness, not an exit", () => {
    it("stops before reading logs and verifies absence when wait rejects while the command runs", async () => {
      const w = await world({ faults: { runMs: 60_000, waitRejectsWhileRunning: true }, stopGraceMs: 2000 });
      const { result } = await startWith(w);
      const ops = w.docker.calls.map(call => call.op);
      expect(ops.indexOf("kill")).toBeGreaterThan(-1);
      expect(ops.indexOf("kill")).toBeLessThan(ops.indexOf("logs"));
      expect(result.body).toMatchObject({ state: "wait_failed", stopReason: "wait_failed", exitCode: null, cleanup: { status: "verified" } });
      expect(await blockingQuarantines(w)).toBe(0);
    });

    it("blocks the host when wait rejects and removal fails", async () => {
      const w = await world({ faults: { runMs: 60_000, waitRejectsWhileRunning: true, removeThrows: true }, stopGraceMs: 2000 });
      const { result } = await startWith(w);
      expect(result.body).toMatchObject({ state: "wait_failed", cleanup: { status: "quarantined", cgroup: "present" } });
      expect(await blockingQuarantines(w)).toBe(1);
      const next = grantFor(w), control = controlFor(w);
      await control.send(next, "grant", { ...next });
      expect((await control.until("rejected", next.grantId)).body.code).toBe("broker_host_liveness_unknown");
    });
  });

  it("treats a create that never answers as ambiguous and retains it", async () => {
    const w = await world({ faults: { createHangs: true }, portTimeoutMs: 50 });
    const grant = grantFor(w), control = controlFor(w);
    await control.send(grant, "grant", { ...grant });
    expect((await control.until("result", grant.grantId)).body).toMatchObject({ state: "setup_failed", stopReason: "broker_create_ambiguous", cleanup: { status: "quarantined" } });
    expect(w.docker.calls.filter(call => call.op === "remove")).toEqual([]);
    expect(await blockingQuarantines(w)).toBe(1);
  });

  describe("3. recovery isolates and never finishes uncertain history", () => {
    it("continues past a truncated grant record and quarantines an empty journal and a start without create", async () => {
      const w = await world();
      // A real unfinished operation with a recorded container.
      const live = grantFor(w), control = controlFor(w);
      await control.send(live, "grant", { ...live });
      const request = await control.until("start_request", live.grantId);
      const ledger = await FileBrokerLedger.open(w.ledgerRoot);
      const make = async (grantRecord: string | null, journal: string | null) => {
        const grantId = newGrantId();
        if (grantRecord === null) await ledger.reserve(grantId, "company-a"); else await writeFile(path.join(w.ledgerRoot, "grants", grantId), grantRecord);
        if (journal !== null) await writeFile(path.join(w.ledgerRoot, "journal", `${grantId}.jsonl`), journal);
        return grantId;
      };
      const truncatedGrant = await make('{"companyId":"comp', `${JSON.stringify({ event: "intent_create", at: 1 })}\n`);
      const emptyJournal = await make(null, "");
      const startWithoutCreate = await make(null, `${JSON.stringify({ event: "started", at: 1 })}\n`);
      const restarted = new BrokerHost({ hostId: "host-1", channel: w.brokerChannel, ring: w.brokerRing, ledger: await FileBrokerLedger.open(w.ledgerRoot),
        docker: w.docker, probe: w.probe, clock: w.clock, policy: { digest: w.policy.digest, pins: { ...w.policy.image }, vectors: w.policy.vectors },
        seccompFile: "/s.json", scratchRoot: w.ledgerRoot });
      const outcomes = await restarted.recover();
      expect(outcomes).toEqual(expect.arrayContaining([
        { grantId: live.grantId, outcome: "verified" },
        { grantId: truncatedGrant, outcome: "quarantined" },
        { grantId: emptyJournal, outcome: "quarantined" },
        { grantId: startWithoutCreate, outcome: "quarantined" },
      ]));
      expect(w.docker.calls.filter(call => call.op === "remove").map(call => call.id)).toEqual([String(request.body.containerId)]);
      expect(await blockingQuarantines(w)).toBe(3);
      // A second sweep finishes nothing uncertain.
      expect((await restarted.recover()).filter(outcome => outcome.outcome !== "quarantined")).toEqual([]);
    });
  });
});
