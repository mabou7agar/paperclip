import { randomUUID } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { activityLog, agents, authUsers, companies, companyMemberships, createDb, heartbeatRuns, issues, nativeWorkspaceCommandOperations } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../../__tests__/helpers/embedded-postgres.js";
import { brokerWorld, pumpHost, type BrokerWorld } from "../__fixtures__/workspace-command-broker.js";
import { PaperclipRunnerToolAuthority } from "../paperclip-runner-tool-authority.js";
import { admitWorkspaceCommandConfinement } from "./admission.js";
import { BrokerNotPublishedError } from "./channel.js";
import { systemBrokerClock } from "./clock.js";
import { bindRunCommandConfinement, bumpCommandWorkspaceGeneration, markOperationsInDoubt, readOperation, releaseQuarantinedOperation, transitionOperation } from "./operations.js";
import { BROKER_BOUNDS, BROKER_POLICY_ENV, brokerWorkspaceKey, type CommandConfinement } from "./policy.js";
import type { WorkspaceCommandBrokerRuntime } from "./runtime.js";

// X01 spy: every child process launch is recorded, and bwrap is made to look installed
// so the legacy U1 path would really reach spawn if any broker-mode path fell back to it.
const spawned = vi.hoisted(() => [] as string[]);
vi.mock("node:child_process", async importOriginal => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const spawn = ((command: string, ...rest: unknown[]) => { spawned.push(String(command)); return (actual.spawn as (...args: unknown[]) => unknown)(command, ...rest); }) as typeof actual.spawn;
  return { ...actual, spawn, default: { ...actual, spawn } };
});
vi.mock("node:fs", async importOriginal => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, existsSync: (file: string) => file === "/usr/bin/bwrap" || actual.existsSync(file) };
});

const support = await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;
const MARKER = "OSA960-PRIVATE-TASK-EXCERPT-7f3c";

describePostgres("broker-mode workspace commands through the run authority", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  const roots: string[] = [];
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("workspace-command-broker-");
    db = createDb(database.connectionString);
  }, 120_000);
  afterAll(async () => {
    await Promise.all(roots.map(root => rm(root, { recursive: true, force: true, maxRetries: 5 })));
    await db?.$client.end({ timeout: 1 });
    await database?.cleanup();
  });

  let prefix = 0;
  async function seed(options: { responsibleUser?: boolean } = {}) {
    const companyId = randomUUID(), agentId = randomUUID(), otherAgentId = randomUUID(), issueId = randomUUID(), runId = randomUUID();
    const userId = options.responsibleUser ? `user-${randomUUID()}` : null;
    await db.insert(companies).values({ id: companyId, name: "Broker", issuePrefix: `BK${++prefix}`, issueCounter: 1 });
    await db.insert(agents).values([
      { id: agentId, companyId, name: "Dot", adapterType: "paperclip_runner", adapterConfig: { provider: "openai_dot", dotWorkspaceAccess: true }, status: "active" },
      { id: otherAgentId, companyId, name: "Other", adapterType: "paperclip_runner", adapterConfig: {}, status: "active" },
    ]);
    if (userId) {
      await db.insert(authUsers).values({ id: userId, name: "Owner", email: `${userId}@example.test`, createdAt: new Date(), updatedAt: new Date() });
      await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: userId, status: "active", membershipRole: "owner" });
    }
    await db.insert(issues).values({ id: issueId, companyId, issueNumber: 1, identifier: `BK${prefix}-1`, title: "Synthetic", status: "in_progress", workMode: "standard", assigneeAgentId: agentId });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, status: "running", runtimeMode: "native", nativeIssueId: issueId,
      invocationSource: "assignment", triggerDetail: "system", contextSnapshot: { issueId }, responsibleUserId: userId });
    await db.update(issues).set({ executionRunId: runId }).where(eq(issues.id, issueId));
    const root = await mkdtemp(path.join(tmpdir(), "broker-workspace-"));
    roots.push(root);
    return { companyId, agentId, otherAgentId, issueId, runId, userId, root: await realpath(root) };
  }
  type Seeded = Awaited<ReturnType<typeof seed>>;

  async function bindBroker(seeded: Seeded, w: BrokerWorld) {
    const decided: CommandConfinement = { version: 1, mode: "broker", policyDigest: w.policy.digest, workspaceKey: brokerWorkspaceKey(seeded.companyId, seeded.root), workspaceGeneration: 1 };
    return bindRunCommandConfinement(db, { companyId: seeded.companyId, runId: seeded.runId, decided }) as Promise<Extract<CommandConfinement, { mode: "broker" }>>;
  }
  function runtimeFor(w: BrokerWorld, overrides: Partial<WorkspaceCommandBrokerRuntime> = {}): WorkspaceCommandBrokerRuntime {
    return { channel: w.control, ring: w.controlRing, clock: w.clock, hostId: "host-1", readPolicy: () => w.policy, pollMs: 5, ...overrides };
  }
  function authorityFor(seeded: Seeded, binding: { commandConfinement?: CommandConfinement; workspaceCommandBroker?: WorkspaceCommandBrokerRuntime }) {
    return new PaperclipRunnerToolAuthority(db, { companyId: seeded.companyId, agentId: seeded.agentId, issueId: seeded.issueId, runId: seeded.runId,
      workMode: "standard", dotRuntime: true, workspaceBridge: true, workspaceRoot: seeded.root, ...binding });
  }
  const receipts = async (runId: string) => {
    const [run] = await db.select({ resultJson: heartbeatRuns.resultJson }).from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    return (run?.resultJson as Record<string, any> | null)?.bridgeToolReceipts ?? {};
  };
  const operationsFor = (runId: string) => db.select().from(nativeWorkspaceCommandOperations).where(eq(nativeWorkspaceCommandOperations.runId, runId));

  it("runs a catalog vector end to end, settles torn_down, replays from the receipt and never launches U1", async () => {
    spawned.length = 0;
    const seeded = await seed(), w = await brokerWorld();
    const confinement = await bindBroker(seeded, w);
    const authority = authorityFor(seeded, { commandConfinement: confinement, workspaceCommandBroker: runtimeFor(w) });
    const run = authority.definitions().find(tool => tool.name === "workspace_run")!;
    expect(JSON.stringify(run.inputSchema)).toContain("vectorId");
    expect(JSON.stringify(run.inputSchema)).not.toContain("program");
    const result = await pumpHost(w, authority.execute({ tool: "workspace_run", callId: "call-1", arguments: { vectorId: "hello" } }));
    expect(result).toMatchObject({ outcome: "completed", state: "exited", exitCode: 0, output: "hello\n", cleanup: "verified" });
    const [operation] = await operationsFor(seeded.runId);
    expect(operation).toMatchObject({ state: "torn_down", vectorId: "hello", workspaceGeneration: 1 });
    expect(Object.values(await receipts(seeded.runId))).toEqual([expect.objectContaining({ state: "completed", tool: "workspace_run", grantId: operation!.grantId })]);
    const replay = await authority.execute({ tool: "workspace_run", callId: "call-1", arguments: { vectorId: "hello" } });
    expect(replay).toEqual(result);
    expect(w.docker.created()).toBe(1);
    expect(spawned.filter(command => command.includes("bwrap"))).toEqual([]);
  });

  it("rejects free program and arguments before any receipt, operation, broker message or activity entry (X05)", async () => {
    const seeded = await seed(), w = await brokerWorld();
    const confinement = await bindBroker(seeded, w);
    const authority = authorityFor(seeded, { commandConfinement: confinement, workspaceCommandBroker: runtimeFor(w) });
    for (const args of [{ program: "/bin/echo", args: [MARKER] }, { vectorId: "hello", args: [MARKER] }, { vectorId: MARKER.toLowerCase() }]) {
      const result = await authority.execute({ tool: "workspace_run", callId: `x-${JSON.stringify(args).length}`, arguments: args });
      expect(result).toMatchObject({ outcome: "failed" });
      expect(JSON.stringify(result)).not.toContain(MARKER);
    }
    expect(await receipts(seeded.runId)).toEqual({});
    expect(await operationsFor(seeded.runId)).toEqual([]);
    expect(w.control.sent).toEqual([]);
    const logged = await db.select().from(activityLog).where(eq(activityLog.companyId, seeded.companyId));
    expect(JSON.stringify(logged).toLowerCase()).not.toContain(MARKER.toLowerCase());
  });

  it("denies, never falls back: removed policy, stale advertisement, resumed run, disabled run and broker failure (X01)", async () => {
    spawned.length = 0;
    const seeded = await seed(), w = await brokerWorld();
    const confinement = await bindBroker(seeded, w);
    // Policy removed after admission: not advertised, and a direct call is denied.
    const removed = authorityFor(seeded, { commandConfinement: confinement, workspaceCommandBroker: runtimeFor(w, { readPolicy: () => null }) });
    expect(removed.definitions().map(tool => tool.name)).not.toContain("workspace_run");
    await expect(removed.execute({ tool: "workspace_run", callId: "removed", arguments: { vectorId: "hello" } })).rejects.toThrow(/not available|missing or changed/);
    // Resumed or rebuilt binding without the record in memory, with a stale legacy advertisement.
    const resumed = authorityFor(seeded, {});
    expect(resumed.definitions().map(tool => tool.name)).toContain("workspace_run");
    await expect(resumed.execute({ tool: "workspace_run", callId: "stale", arguments: { program: "/bin/sh", args: ["-c", "true"] } })).rejects.toThrow(/missing or changed/);
    await expect(resumed.execute({ tool: "workspace_run", callId: "stale-2", arguments: { vectorId: "hello" } })).rejects.toThrow(/missing or changed/);
    // Same stale advertisement with broker wiring present: free arguments are refused, not run locally.
    const rewired = authorityFor(seeded, { workspaceCommandBroker: runtimeFor(w) });
    expect(await rewired.execute({ tool: "workspace_run", callId: "stale-3", arguments: { program: "/bin/sh", args: ["-c", "true"] } }))
      .toMatchObject({ outcome: "failed", code: "runner_broker_vector_required" });
    // Broker publication failure settles unknown and holds the workspace; no local command.
    const failing = authorityFor(seeded, { commandConfinement: confinement, workspaceCommandBroker: runtimeFor(w, { channel: { send: async () => { throw new Error("spool gone"); }, receive: async () => [] } }) });
    expect(await failing.execute({ tool: "workspace_run", callId: "fail", arguments: { vectorId: "hello" } })).toMatchObject({ outcome: "unknown", code: "broker_publication_uncertain" });
    // Disabled run.
    const disabled = await seed();
    await bindRunCommandConfinement(db, { companyId: disabled.companyId, runId: disabled.runId, decided: { version: 1, mode: "disabled", reason: "broker_provider_shell_not_proven" } });
    const disabledAuthority = authorityFor(disabled, {});
    await expect(disabledAuthority.execute({ tool: "workspace_run", callId: "d", arguments: { program: "/bin/true" } })).rejects.toThrow(/disabled/);
    expect(spawned.filter(command => command.includes("bwrap"))).toEqual([]);
    // Positive control: a legacy run (no record, U-D3 unchanged) does reach the spy.
    const legacy = await seed();
    await authorityFor(legacy, {}).execute({ tool: "workspace_run", callId: "legacy", arguments: { program: "/bin/true", args: [] } });
    expect(spawned.filter(command => command.includes("bwrap"))).toEqual(["/usr/bin/bwrap"]);
  });

  it("denies writes to git metadata at any depth in broker and disabled runs only (X01/U7)", async () => {
    const seeded = await seed(), w = await brokerWorld();
    const confinement = await bindBroker(seeded, w);
    const authority = authorityFor(seeded, { commandConfinement: confinement, workspaceCommandBroker: runtimeFor(w) });
    for (const target of [".git", ".git/config", "sub/.GIT/hooks/pre-commit"]) {
      const result = await authority.execute({ tool: "workspace_write", callId: `w-${target}`, arguments: { path: target, text: "[core]\nfsmonitor = x", expectedSha256: null } });
      expect(result).toMatchObject({ outcome: "failed", message: "runner_workspace_git_metadata_denied" });
    }
    expect(await authority.execute({ tool: "workspace_write", callId: "ok", arguments: { path: "notes.txt", text: "fine", expectedSha256: null } })).toMatchObject({ byteSize: 4 });
    const legacy = await seed();
    expect(await authorityFor(legacy, {}).execute({ tool: "workspace_write", callId: "legacy-git", arguments: { path: ".gitignore", text: "x", expectedSha256: null } })).toMatchObject({ byteSize: 1 });
  });

  it("binds once and never moves a broker or disabled run to legacy; an unconfigured server writes nothing (upgrade-safe)", async () => {
    const seeded = await seed(), w = await brokerWorld();
    const confinement = await bindBroker(seeded, w);
    expect(await bindRunCommandConfinement(db, { companyId: seeded.companyId, runId: seeded.runId, decided: { version: 1, mode: "legacy" } })).toEqual(confinement);
    // Old-saved state: a legacy run with a pending receipt from the previous release.
    const old = await seed();
    const saved = { bridgeToolReceipts: { k: { digest: "d", tool: "workspace_run", state: "pending" } } };
    await db.update(heartbeatRuns).set({ resultJson: saved }).where(eq(heartbeatRuns.id, old.runId));
    expect(await admitWorkspaceCommandConfinement(db, { companyId: old.companyId, runId: old.runId, providerKind: "openai_dot", workspaceRoot: old.root, environment: {} })).toEqual({});
    expect((await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, old.runId)))[0]!.resultJson).toEqual(saved);
    // Configured but unsealed: permanently disabled by name, saved receipts kept.
    const bound = await admitWorkspaceCommandConfinement(db, { companyId: old.companyId, runId: old.runId, providerKind: "openai_dot", workspaceRoot: old.root,
      environment: { [BROKER_POLICY_ENV]: path.join(old.root, "missing-policy.json") } });
    expect(bound.confinement).toMatchObject({ mode: "disabled" });
    expect((await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, old.runId)))[0]!.resultJson).toMatchObject(saved);
  });

  it("holds one operation per workspace and per company across replicas, and settles crash cuts as unknown (X04)", async () => {
    const seeded = await seed(), w = await brokerWorld();
    const confinement = await bindBroker(seeded, w);
    const lost = authorityFor(seeded, { commandConfinement: confinement, workspaceCommandBroker: runtimeFor(w, { channel: { send: async () => { throw new Error("lost ack"); }, receive: async () => [] } }) });
    expect(await lost.execute({ tool: "workspace_run", callId: "a", arguments: { vectorId: "hello" } })).toMatchObject({ outcome: "unknown" });
    const replica = authorityFor(seeded, { commandConfinement: confinement, workspaceCommandBroker: runtimeFor(w) });
    expect(await replica.execute({ tool: "workspace_run", callId: "b", arguments: { vectorId: "hello" } })).toMatchObject({ outcome: "failed", code: "broker_workspace_quarantined" });
    expect(await replica.execute({ tool: "workspace_run", callId: "a", arguments: { vectorId: "hello" } })).toMatchObject({ outcome: "unknown" });
    expect(w.docker.created()).toBe(0);
    const [held] = await operationsFor(seeded.runId);
    await expect(releaseQuarantinedOperation(db, { companyId: seeded.companyId, grantId: held!.grantId, containerId: "f".repeat(64) })).rejects.toThrow("broker_release_identity_mismatch");
    await releaseQuarantinedOperation(db, { companyId: seeded.companyId, grantId: held!.grantId, containerId: null });
    // Certainly-unpublished failure releases the workspace.
    const unpublished = authorityFor(seeded, { commandConfinement: confinement, workspaceCommandBroker: runtimeFor(w, { channel: { send: async () => { throw new BrokerNotPublishedError("broker_spool_unavailable"); }, receive: async () => [] } }) });
    expect(await unpublished.execute({ tool: "workspace_run", callId: "c", arguments: { vectorId: "hello" } })).toMatchObject({ outcome: "failed", code: "broker_spool_unavailable" });
    // Two replicas racing for the same workspace: exactly one admission.
    const results = await Promise.all(["r1", "r2"].map(callId => pumpHost(w, replica.execute({ tool: "workspace_run", callId, arguments: { vectorId: "hello" } }))));
    expect(results.filter(result => (result as { outcome: string }).outcome === "completed")).toHaveLength(1);
    expect(results.filter(result => (result as { code?: string }).code === "broker_workspace_busy")).toHaveLength(1);
    // Coordinator lost mid-operation (deploy lands mid-run): in doubt, never guessed, never redispatched.
    const [completed] = (await operationsFor(seeded.runId)).filter(row => row.state === "torn_down" && row.callKey !== held!.callKey);
    expect(await transitionOperation(db, completed!.grantId, "exited")).toBeNull();
    const inFlight = await seed(), w2 = await brokerWorld();
    const flightConfinement = await bindBroker(inFlight, w2);
    const stuck = authorityFor(inFlight, { commandConfinement: flightConfinement, workspaceCommandBroker: runtimeFor(w2, { channel: { send: async () => {}, receive: async () => [] } }) });
    const pending = stuck.execute({ tool: "workspace_run", callId: "p", arguments: { vectorId: "hello" } });
    let row = null;
    for (let i = 0; i < 200 && row?.state !== "published"; i++) { await new Promise(resolve => setTimeout(resolve, 5)); [row] = await operationsFor(inFlight.runId); }
    expect(await markOperationsInDoubt(db, [row!.grantId])).toEqual([row!.grantId]);
    expect(await pending).toMatchObject({ outcome: "unknown" });
    expect((await readOperation(db, row!.grantId))?.state).toBe("unknown");
  }, 60_000);

  // F1: each invalidator writes a row the fence locks. Committed before the fence, start is
  // refused; blocked behind the fence, it commits after start_authorized and stops the lease.
  const invalidators: Array<[string, (seeded: Seeded) => Promise<unknown>, { responsibleUser?: boolean }]> = [
    ["reassignment", seeded => db.update(issues).set({ assigneeAgentId: seeded.otherAgentId }).where(eq(issues.id, seeded.issueId)), {}],
    ["run cancel", seeded => db.update(heartbeatRuns).set({ status: "cancelled" }).where(eq(heartbeatRuns.id, seeded.runId)), {}],
    ["agent pause", seeded => db.update(agents).set({ status: "paused" }).where(eq(agents.id, seeded.agentId)), {}],
    ["agent termination", seeded => db.update(agents).set({ status: "terminated" }).where(eq(agents.id, seeded.agentId)), {}],
    ["company pause", seeded => db.update(companies).set({ status: "paused" }).where(eq(companies.id, seeded.companyId)), {}],
    ["company access revoked", seeded => db.update(companyMemberships).set({ status: "suspended" }).where(eq(companyMemberships.principalId, seeded.userId!)), { responsibleUser: true }],
    ["workspace generation bump", seeded => bumpCommandWorkspaceGeneration(db, { companyId: seeded.companyId, runId: seeded.runId }), {}],
  ];

  it.each(invalidators)("%s committed before start_authorized prevents start", async (_name, invalidate, options) => {
    const seeded = await seed(options), w = await brokerWorld();
    const confinement = await bindBroker(seeded, w);
    const trace: string[] = [];
    const brokerSend = w.brokerChannel.send.bind(w.brokerChannel);
    w.brokerChannel.send = async message => {
      if (message.envelope.type === "start_request") { await invalidate(seeded); trace.push("invalidator:committed"); }
      return brokerSend(message);
    };
    const authority = authorityFor(seeded, { commandConfinement: confinement, workspaceCommandBroker: runtimeFor(w, { trace: event => { trace.push(event); } }) });
    const result = await pumpHost(w, authority.execute({ tool: "workspace_run", callId: "f1", arguments: { vectorId: "hello" } }));
    expect(trace[0]).toBe("invalidator:committed");
    expect(trace).not.toContain("fence:start_authorized");
    expect(result).toMatchObject({ outcome: "completed", state: "stopped", stopReason: "cancelled", cleanup: "verified" });
    expect(w.docker.started()).toBe(0);
  }, 60_000);

  it.each(invalidators)("%s racing the fence waits for start_authorized, then stops the started command", async (_name, invalidate, options) => {
    // Real clock: the fence is held for 300 ms of wall time, which must stay inside the start token's 2 s life.
    const seeded = await seed(options), w = await brokerWorld({ clock: systemBrokerClock, faults: { runMs: 60_000 } });
    const confinement = await bindBroker(seeded, w);
    const trace: string[] = [];
    let invalidation: Promise<unknown> | null = null;
    const authority = authorityFor(seeded, { commandConfinement: confinement, workspaceCommandBroker: runtimeFor(w, { pollMs: 20, trace: async event => {
      trace.push(event);
      if (event !== "fence:start_authorized") return;
      invalidation = invalidate(seeded).then(() => trace.push("invalidator:committed"));
      // The invalidator must still be blocked on a fence lock while the fence holds it.
      await new Promise(resolve => setTimeout(resolve, 300));
      trace.push("fence:committing");
    } }) });
    const result = await pumpHost(w, authority.execute({ tool: "workspace_run", callId: "f1", arguments: { vectorId: "hello" } }), 10);
    await invalidation;
    expect(trace.indexOf("fence:committing")).toBeLessThan(trace.indexOf("invalidator:committed"));
    expect(w.docker.started()).toBe(1);
    expect(result).toMatchObject({ outcome: "completed", state: "stopped", cleanup: "verified" });
    expect(["cancelled", "lease_expired"]).toContain((result as { stopReason: string }).stopReason);
  }, 60_000);

  it("keeps two companies' replies apart on one shared spool while one queues behind the other (X03 round 1)", async () => {
    const w = await brokerWorld({ spool: true });
    const first = await seed(), second = await seed();
    const [a, b] = await Promise.all([bindBroker(first, w), bindBroker(second, w)]);
    const runA = authorityFor(first, { commandConfinement: a, workspaceCommandBroker: runtimeFor(w) });
    const runB = authorityFor(second, { commandConfinement: b, workspaceCommandBroker: runtimeFor(w) });
    const results = await pumpHost(w, Promise.all([
      runA.execute({ tool: "workspace_run", callId: "a", arguments: { vectorId: "hello" } }),
      runB.execute({ tool: "workspace_run", callId: "b", arguments: { vectorId: "hello" } }),
    ]));
    expect(results).toEqual([expect.objectContaining({ outcome: "completed", state: "exited" }), expect.objectContaining({ outcome: "completed", state: "exited" })]);
    expect(w.docker.started()).toBe(2);
    for (const seeded of [first, second]) expect((await operationsFor(seeded.runId)).map(row => row.state)).toEqual(["torn_down"]);
  }, 60_000);

  it("refuses a result or start for another company's grant (cross-company substitution)", async () => {
    const seeded = await seed(), w = await brokerWorld();
    const confinement = await bindBroker(seeded, w);
    const forwarded = w.brokerChannel.send.bind(w.brokerChannel);
    w.brokerChannel.send = async message => {
      if (message.envelope.type === "start_request") {
        // An authentic broker message bound to another company with the same grant ID is ignored.
        const { signMessage } = await import("./protocol.js");
        await forwarded(signMessage(w.brokerRing, { ...message.envelope, companyId: randomUUID(), seq: 1, body: { ...message.envelope.body } }));
      }
      return forwarded(message);
    };
    const authority = authorityFor(seeded, { commandConfinement: confinement, workspaceCommandBroker: runtimeFor(w) });
    const result = await pumpHost(w, authority.execute({ tool: "workspace_run", callId: "x", arguments: { vectorId: "hello" } }));
    expect(result).toMatchObject({ outcome: "completed", state: "exited" });
    expect(w.docker.started()).toBe(1);
    expect(await db.execute(sql`select count(*)::int as count from native_workspace_command_operations where company_id <> ${seeded.companyId} and run_id = ${seeded.runId}`)).toEqual([{ count: 0 }]);
  });

  it.each([["cancel delivered", false], ["cancel lost, lease expiry only", true]])("measures stop latency after a post-start revocation, %s (real clock)", async (label, dropCancel) => {
    const seeded = await seed(), w = await brokerWorld({ clock: systemBrokerClock, faults: { runMs: 60_000 } });
    if (dropCancel) {
      const controlSend = w.control.send.bind(w.control);
      w.control.send = async message => { if (message.envelope.type !== "cancel") await controlSend(message); };
    }
    const confinement = await bindBroker(seeded, w);
    const authority = authorityFor(seeded, { commandConfinement: confinement, workspaceCommandBroker: runtimeFor(w, { pollMs: 20 }) });
    let revokedAt = 0;
    const brokerSend = w.brokerChannel.send.bind(w.brokerChannel);
    w.brokerChannel.send = async message => {
      await brokerSend(message);
      if (message.envelope.type === "started") {
        // Revoke right after start. Renewal stops; the broker stops at lease expiry or on cancel.
        setTimeout(() => { void db.update(agents).set({ status: "paused" }).where(eq(agents.id, seeded.agentId)).then(() => { revokedAt = Date.now(); }); }, 50);
      }
    };
    const result = await pumpHost(w, authority.execute({ tool: "workspace_run", callId: "lat", arguments: { vectorId: "hello" } }), 10);
    const kill = w.docker.calls.find(call => call.op === "kill")!;
    const latencyMs = kill.at - revokedAt;
    console.info(`[OSA-960] stop latency (${label}): ${latencyMs} ms; lease ${BROKER_BOUNDS.leaseMs} ms, renewal every ${Math.floor(BROKER_BOUNDS.leaseMs / 3)} ms`);
    expect(result).toMatchObject({ outcome: "completed", state: "stopped", stopReason: dropCancel ? "lease_expired" : "cancelled" });
    expect(latencyMs).toBeGreaterThanOrEqual(0);
    expect(latencyMs).toBeLessThanOrEqual(BROKER_BOUNDS.leaseMs + Math.floor(BROKER_BOUNDS.leaseMs / 3) + 500);
  }, 60_000);
});
