import { createDeliveryWorkCoordinator } from "../delivery-work-coordinator.js";
import { registerRunDispatchWork } from "./dispatch-work.js";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { agentWakeupRequests, agents, agentTaskSessions, executionWorkspaces, companies, createDb, heartbeatRuns, issues, type Db } from "@paperclipai/db";
import { eq } from "drizzle-orm";
import { startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { createHeartbeatQueueTestDependencies } from "../../__tests__/helpers/heartbeat-queue.js";
import { createHeartbeatQueue } from "./queue.js";
import * as capacity from "./admission-capacity.js";
import { reserveAdmission } from "./admission.js";
import { isFastLane, withExistingFastLane } from "./timer-policy.js";
import { adaptiveAdmissionPolicy } from "../../config.js";

const GiB = 1024 ** 3;
const free = { hostTotal: 48 * GiB, hostCpus: 12, idleCpus: 11, cpuLimit: 10, cpuUsed: 1,
  hostAvailable: 30 * GiB, memoryLimit: 20 * GiB, memoryUsed: 4 * GiB };
it("reserves host and container headroom and shares burst capacity", async () => {
  const ceiling = (patch: Partial<typeof free>) => capacity.admissionCeiling({ ...free, ...patch }, 2, 0,
    { cpuReserve: 2, minRunning: 0, maxRunning: null, fastLaneSlots: 2 });
  expect(ceiling({})).toBe(10);
  expect(ceiling({ hostTotal: 8 * GiB, hostAvailable: 8 * GiB, memoryLimit: Infinity })).toBe(6);
  expect(ceiling({ idleCpus: 2 })).toBe(2);
  expect(ceiling({ cpuUsed: 9.5 })).toBe(2);
  expect(ceiling({ hostAvailable: 3 * GiB })).toBe(3);
  expect(ceiling({ memoryUsed: 18 * GiB })).toBe(2);
  expect(ceiling({ idleCpus: NaN })).toBe(0);
  const sample = capacity.capacitySampler(async () => ({ ...free, hostAvailable: 3 * GiB }));
  expect((await sample())(2)).toBe(true);
  expect((await sample())(3)).toBe(false);
});

it("keeps a minimum of runs active under processor load, but never without memory", () => {
  const policy = { cpuReserve: 2, minRunning: 4, maxRunning: null, fastLaneSlots: 2 };
  const busy = { ...free, idleCpus: 0, cpuUsed: 10 };
  const at = (running: number, patch = {}, p = {}) =>
    capacity.admissionCeiling({ ...busy, ...patch }, running, 0, { ...policy, ...p });
  expect(at(0)).toBe(4);
  expect(at(3)).toBe(4);
  expect(at(4)).toBe(4);
  // Above the minimum, processor load holds new starts and stops no active run.
  expect(at(6)).toBe(6);
  // Memory on the host or in the controller still wins.
  expect(at(1, { hostAvailable: 2 * GiB })).toBe(1);
  expect(at(1, { memoryUsed: 18 * GiB })).toBe(1);
  // Three recent starts may not have used their memory yet.
  expect(capacity.admissionCeiling({ ...busy, hostAvailable: 5 * GiB }, 3, 3, policy)).toBe(3);
  // A small controller cannot be pushed past its own size.
  expect(at(0, { cpuLimit: 1 })).toBe(1);
  // Missing metrics hold every start.
  expect(at(0, { idleCpus: NaN })).toBe(0);
  expect(at(0, { memoryUsed: NaN })).toBe(0);
});

it("applies the configured reserve, minimum and maximum, and ignores invalid values", () => {
  try {
    expect(adaptiveAdmissionPolicy()).toEqual({ cpuReserve: 2, minRunning: 4, maxRunning: null, fastLaneSlots: 2 });
    vi.stubEnv("PAPERCLIP_ADMISSION_CPU_RESERVE", "0");
    vi.stubEnv("PAPERCLIP_ADMISSION_MIN_RUNNING", "6");
    vi.stubEnv("PAPERCLIP_ADMISSION_MAX_RUNNING", "14");
    expect(adaptiveAdmissionPolicy()).toEqual({ cpuReserve: 0, minRunning: 6, maxRunning: 14, fastLaneSlots: 2 });
    expect(capacity.admissionCeiling({ ...free, idleCpus: 0 }, 0)).toBe(6);
    expect(capacity.admissionCeiling({ ...free, idleCpus: 12, cpuUsed: 0 }, 9)).toBe(14);
    vi.stubEnv("PAPERCLIP_ADMISSION_CPU_RESERVE", "-1");
    vi.stubEnv("PAPERCLIP_ADMISSION_MIN_RUNNING", "many");
    vi.stubEnv("PAPERCLIP_ADMISSION_MAX_RUNNING", "0");
    expect(adaptiveAdmissionPolicy()).toEqual({ cpuReserve: 2, minRunning: 4, maxRunning: null, fastLaneSlots: 2 });
  } finally { vi.unstubAllEnvs(); }
});

it("lets a fast-lane run start on a busy host, within its own places and never without memory", async () => {
  const busy = { ...free, idleCpus: 0, cpuUsed: 10 };
  const at = async (running: number, fastLaneRunning?: number, patch = {}, starting = 0) =>
    (await capacity.capacitySampler(async () => ({ ...busy, ...patch }))())(running, starting, fastLaneRunning);
  try {
    // Ten runs fill the host. Only the fast lane still starts, twice.
    expect(await at(10)).toBe(false);
    expect(await at(10, 0)).toBe(true);
    expect(await at(11, 1)).toBe(true);
    expect(await at(12, 2)).toBe(false);
    // Memory on the host or in the controller, or a missing metric, still holds it.
    expect(await at(10, 0, { hostAvailable: 2 * GiB })).toBe(false);
    expect(await at(10, 0, { memoryUsed: 18 * GiB })).toBe(false);
    expect(await at(10, 0, { hostAvailable: 5 * GiB }, 3)).toBe(false);
    expect(await at(10, 0, { memoryUsed: NaN })).toBe(false);
    for (const metric of ["idleCpus", "cpuUsed", "hostCpus", "cpuLimit"])
      expect(await at(10, 0, { [metric]: NaN })).toBe(false);
    // Zero places turns it off; a full fast lane still uses normal places.
    vi.stubEnv("PAPERCLIP_ADMISSION_FAST_LANE_SLOTS", "0");
    expect(await at(10, 0)).toBe(false);
    expect(await at(3, 2)).toBe(true);
  } finally { vi.unstubAllEnvs(); }
});

it("keeps an agent's own lane when settings come from an import or a plugin", () => {
  const on = { heartbeat: { fastLane: true, enabled: false } }, off = { heartbeat: { enabled: false } };
  expect(withExistingFastLane(on)).toEqual(off);
  expect(withExistingFastLane(on, off)).toEqual(off);
  expect(withExistingFastLane(off, on)).toEqual(on);
  expect(withExistingFastLane({}, on)).toEqual({ heartbeat: { fastLane: true } });
  expect(withExistingFastLane({ a: 1 })).toEqual({ a: 1 });
  expect(isFastLane({ heartbeat: { fastLane: "true" } })).toBe(false);
});

it("averages processor use over fifteen seconds instead of one moment", async () => {
  let at = 1000, idle = 0, total = 0, usage = 0;
  const pass = (ms: number, idleShare: number) => { at += ms; total += ms; idle += ms * idleShare; usage += ms * 1000; };
  const read = capacity.cpuUsageWindow(async () => ({ at, idle, total, usage }), () => at, async ms => pass(ms, 0));
  // The first reading has no history and waits for a short span.
  expect((await read()).idleShare).toBe(0);
  for (let i = 0; i < 9; i += 1) { pass(1000, 1); await read(); }
  pass(1000, 0);
  // One busy second after nine idle ones is not a busy host.
  const { idleShare, cpuUsed } = await read();
  expect(idleShare).toBeGreaterThan(0.85);
  expect(cpuUsed).toBeCloseTo(1);
  // Readings older than the window no longer count.
  pass(16_000, 1);
  expect((await read()).idleShare).toBe(0);
});

it("does not spend startup headroom twice when telemetry lags a batch", async () => {
  const measure = async () => ({ ...free, hostAvailable: 5 * GiB });
  const first = await capacity.capacitySampler(measure)();
  expect([0, 1, 2, 3].map(n => first(n, n))).toEqual([true, true, true, false]);
  const next = await capacity.capacitySampler(measure)();
  expect(next(3, 3)).toBe(false);
});

it("uses host memory at the cgroup root and requires accounting for finite limits", async () => {
  const info = "MemTotal: 16777216 kB\nMemAvailable: 8388608 kB";
  const root = async (file: string) => {
    if (file === "cgroup.controllers") return "cpu memory";
    throw Object.assign(new Error(file), { code: "ENOENT" });
  };
  const measured = await capacity.controllerResources(info, root);
  expect(measured).toMatchObject({ memoryLimit: Infinity, hostAvailable: 8 * GiB, memoryUsed: 8 * GiB });
  expect(measured.cpuLimit).toBeGreaterThan(0);
  await expect(capacity.controllerResources(info, async file =>
    file === "memory.max" ? String(4 * GiB) : root(file))).rejects.toThrow("memory.current");
});

let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
let db: Db;
beforeAll(async () => {
  database = await startEmbeddedPostgresTestDatabase("adaptive-admission");
  db = createDb(database.connectionString, { maxConnections: 6 });
}, 90000);
afterAll(async () => { await db?.$client.end(); await database?.cleanup(); });

async function seed(prefix: string, slots: number, count: number) {
  const [company] = await db.insert(companies).values({ name: prefix, issuePrefix: prefix }).returning();
  const companyId = company.id;
  const [agent] = await db.insert(agents).values({ companyId, name: "Load worker", role: "engineer", status: "idle",
    adapterType: "process", adapterConfig: {}, runtimeConfig: { heartbeat: { maxConcurrentRuns: slots } } }).returning();
  const base = { companyId, agentId: agent.id };
  const tasks = await db.insert(issues).values(Array.from({ length: count }, (_, i) => ({
    companyId, title: "Job " + i, status: "todo", assigneeAgentId: agent.id,
  }))).returning();
  const runs = await db.insert(heartbeatRuns).values(tasks.map(t => ({
    ...base, status: "queued", invocationSource: "assignment", responsibleUserId: "test-owner",
    issueId: t.id, contextSnapshot: { issueId: t.id, plan: t.title },
  }))).returning();
  const sessions = await db.insert(agentTaskSessions).values(tasks.map(t => ({
    ...base, taskKey: t.id, adapterType: "process", sessionParamsJson: { sessionId: crypto.randomUUID(), plan: t.title },
  }))).returning();
  return { agent, runs, sessions };
}

it("serializes competing claim transactions even across different agents", async () => {
  const a = await seed("ONE", 2, 1);
  const b = await seed("TWO", 2, 1);
  const ids = [a,b].map(f => f.runs[0].id);
  const results = await Promise.all(ids.map(id => db.transaction(async tx => {
    if (!await reserveAdmission(tx as unknown as Db, id, 2, n => n < 1)) return false;
    await tx.update(heartbeatRuns).set({ status: "running" }).where(eq(heartbeatRuns.id, id));
    return true;
  })));
  expect(results.filter(Boolean)).toHaveLength(1);
  for (const id of ids) await db.update(heartbeatRuns).set({ status: "cancelled" }).where(eq(heartbeatRuns.id, id));
});

it("counts fast-lane runs across agents and keeps each agent's own limit", async () => {
  const fast = await seed("FA", 2, 3);
  const other = await seed("FB", 5, 3);
  const normal = await seed("FN", 5, 1);
  for (const { agent } of [fast, other]) await db.update(agents)
    .set({ runtimeConfig: { heartbeat: { ...(agent.runtimeConfig.heartbeat as object), fastLane: true } } }).where(eq(agents.id, agent.id));
  const seenFast: Array<number | undefined> = [];
  const full = (_running: number, _starting?: number, fastLaneRunning?: number) => {
    seenFast.push(fastLaneRunning);
    return fastLaneRunning !== undefined && fastLaneRunning < 2;
  };
  const claim = (id: string, limit: number, fastLane?: boolean) => db.transaction(async tx => {
    if (!await reserveAdmission(tx as unknown as Db, id, limit, full, undefined, fastLane)) return false;
    await tx.update(heartbeatRuns).set({ status: "running" }).where(eq(heartbeatRuns.id, id));
    return true;
  });
  expect(await claim(normal.runs[0].id, 5)).toBe(false);
  expect(await claim(fast.runs[0].id, 1, true)).toBe(true);
  // One run of this agent is active, so its own limit of one holds the next.
  expect(await claim(fast.runs[1].id, 1, true)).toBe(false);
  expect(await claim(other.runs[0].id, 5, true)).toBe(true);
  // Both places are taken, by two agents.
  expect(await claim(other.runs[1].id, 5, true)).toBe(false);
  expect(seenFast).toEqual([undefined, 0, 1, 2]);
  for (const { runs } of [fast, other, normal]) for (const run of runs)
    await db.update(heartbeatRuns).set({ status: "cancelled" }).where(eq(heartbeatRuns.id, run.id));
});

it("starts a fast-lane agent's queued run while the host is full, and no other agent's", async () => {
  vi.stubEnv("PAPERCLIP_ADAPTIVE_ADMISSION", "true");
  vi.stubEnv("PAPERCLIP_ADMISSION_MIN_RUNNING", "0");
  const sample = vi.spyOn(capacity, "sampleAdmission").mockImplementation(async () =>
    capacity.capacitySampler(async () => ({ ...free, idleCpus: 0, cpuUsed: 10 }))());
  try {
    const normal = await seed("BUSY", 5, 1);
    const quick = await seed("QUICK", 5, 1);
    const [agent] = await db.update(agents).set({ runtimeConfig: { heartbeat: { maxConcurrentRuns: 5, fastLane: true } } })
      .where(eq(agents.id, quick.agent.id)).returning();
    const byId = new Map([[normal.agent.id, normal.agent], [agent.id, agent]]);
    const deps = createHeartbeatQueueTestDependencies(db);
    deps.getAgent.mockImplementation(async (id: string) => byId.get(id)!);
    const queue = createHeartbeatQueue(db, deps);
    await queue.startNextQueuedRunForAgent(normal.agent.id);
    expect(deps.executeRun).not.toHaveBeenCalled();
    await queue.startNextQueuedRunForAgent(agent.id);
    await vi.waitFor(() => expect(deps.executeRun.mock.calls.map(([id]) => id)).toEqual([quick.runs[0].id]));
    for (const { runs } of [normal, quick]) await db.update(heartbeatRuns).set({ status: "cancelled" }).where(eq(heartbeatRuns.id, runs[0].id));
  } finally { sample.mockRestore(); vi.unstubAllEnvs(); }
});

it("drains independent tasks once after pressure clears and preserves every session", async () => {
  const sample = vi.spyOn(capacity, "sampleAdmission");
  try {
    for (const slots of [1,3]) {
      vi.stubEnv("PAPERCLIP_ADAPTIVE_ADMISSION", String(slots === 3));
      const { agent, runs, sessions } = await seed(slots === 1 ? "SER" : "PAR", slots === 3 ? 5 : 1, 12);
      const deps = createHeartbeatQueueTestDependencies(db);
      deps.getAgent.mockResolvedValue(agent);
      const queue = createHeartbeatQueue(db, deps);
      if (slots === 3) {
        sample.mockResolvedValue(() => false);
        await queue.startNextQueuedRunForAgent(agent.id);
        expect(deps.executeRun).not.toHaveBeenCalled();
        sample.mockImplementation(capacity.capacitySampler(async () => ({ ...free, hostAvailable: 5 * GiB })));
      }
      const seen = new Set<string>();
      let peak = 0;
      const start = performance.now();
      const work: Promise<void>[] = [];
      deps.executeRun.mockImplementation(id => {
        const job = (async () => {
          expect(seen.has(id)).toBe(false);
          seen.add(id);
          await new Promise(resolve => setTimeout(resolve, 250));
          await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, id));
        })();
        work.push(job);
        return job;
      });
      while (seen.size < runs.length) {
        await queue.startNextQueuedRunForAgent(agent.id);
        expect(work.length).toBeGreaterThan(0);
        peak = Math.max(peak, work.length);
        await Promise.all(work.splice(0));
      }
      const elapsedMs = Math.round(performance.now() - start);
      const final = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agent.id));
      expect(final).toHaveLength(12);
      expect(final.every(r => r.status === "succeeded" && !r.retryOfRunId &&
        r.contextSnapshot?.plan === runs.find(j => j.id === r.id)?.contextSnapshot?.plan)).toBe(true);
      expect(await db.select().from(agentTaskSessions).where(eq(agentTaskSessions.agentId, agent.id)))
        .toEqual(expect.arrayContaining(sessions));
      expect(deps.executeRun).toHaveBeenCalledTimes(12);
      expect(peak).toBe(slots);
      console.log(JSON.stringify({ slots, peak, elapsedMs, jobs: seen.size }));
    }
  } finally { sample.mockRestore(); vi.unstubAllEnvs(); }
}, 60000);

it("holds a second workspace record on the same path until release", async () => {
  const { agent, runs } = await seed("DIR", 3, 2);
  for (const run of runs) {
    const [workspace] = await db.insert(executionWorkspaces).values({
      companyId: agent.companyId, sourceIssueId: run.issueId, name: run.id,
      cwd: "/shared", strategyType: "project_primary", mode: "shared_workspace",
    }).returning();
    await db.update(issues).set({ executionWorkspaceId: workspace.id }).where(eq(issues.id, run.issueId!));
  }
  const check = () => db.transaction(tx => reserveAdmission(tx as unknown as Db, runs[1].id, 3, () => true));
  await db.update(heartbeatRuns).set({ status: "running" }).where(eq(heartbeatRuns.id, runs[0].id));
  expect(await check()).toBe(false);
  await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, runs[0].id));
  expect(await check()).toBe(true);
});

it("automatically resumes the original queued rows once, then sleeps", async () => {
  const { agent, runs } = await seed("AUT", 3, 3);
  const deps = createHeartbeatQueueTestDependencies(db);
  deps.getAgent.mockResolvedValue(agent);
  const queue = createHeartbeatQueue(db, deps);
  const errors: unknown[] = [];
  const coordinator = createDeliveryWorkCoordinator({ owner: db, canRun: () => true,
    onError: e => errors.push(e) });
  vi.stubEnv("PAPERCLIP_ADAPTIVE_ADMISSION", "true");
  vi.stubEnv("PAPERCLIP_ADMISSION_MIN_RUNNING", "0");
  let busy = true;
  const sample = vi.spyOn(capacity, "sampleAdmission").mockImplementation(async () =>
    capacity.capacitySampler(async () => ({ ...free, idleCpus: busy ? 2 : 10 }))());
  const scans: number[] = [];
  const scan = async () => {
    const claimed = await queue.startNextQueuedRunForAgent(agent.id);
    scans.push(claimed.length);
  };
  const worker = registerRunDispatchWork(coordinator, {
    schedulingSuppressed: async () => false, promoteDueScheduledRetries: async () => {},
    nextScheduledRetryAt: async () => null, resumeQueuedRunsAfterDrain: scan,
  }, () => true);
  try {
    await worker.ready;
    expect(deps.executeRun).not.toHaveBeenCalled();
    busy = false;
    await vi.waitFor(() => expect(deps.executeRun).toHaveBeenCalledTimes(3), { timeout: 15000 });
    expect(new Set(deps.executeRun.mock.calls.map(([id]) => id))).toEqual(new Set(runs.map(r => r.id)));
    await vi.waitFor(() => expect(coordinator.nextWakeAt()).toBeNull(), { timeout: 3000 });
    // The successful claim emits an issue-review milestone. Its follow-up
    // scan must find no further work. Observe past the next possible deadline.
    await new Promise(resolve => setTimeout(resolve, 5500));
    expect(scans[0]).toBe(0);
    expect(scans.filter(count => count > 0)).toEqual([3]);
    expect(deps.executeRun).toHaveBeenCalledTimes(3);
    expect(coordinator.nextWakeAt()).toBeNull();
    expect(errors).toEqual([]);
  } finally {
    await worker.stop(); await coordinator.stop(); sample.mockRestore(); vi.unstubAllEnvs();
  }
}, 25000);

it("skips a stale parent completion even when status changed back before claim", async () => {
  const { agent, runs: [run] } = await seed("STALE", 1, 1);
  const issueId = run.issueId!;
  const [parent] = await db.update(issues).set({ status: "in_progress" }).where(eq(issues.id, issueId)).returning();
  const [wake] = await db.insert(agentWakeupRequests).values({ companyId: agent.companyId, agentId: agent.id,
    status: "queued", source: "automation", reason: "issue_blockers_resolved", payload: { issueId } }).returning();
  await db.update(heartbeatRuns).set({ wakeupRequestId: wake.id, contextSnapshot: {
    issueId, wakeReason: wake.reason, source: "workspace.finalize", parentCompletionStatusVersion: parent.statusVersion,
  } }).where(eq(heartbeatRuns.id, run.id));
  await db.update(issues).set({ status: "blocked" }).where(eq(issues.id, issueId));
  const [current] = await db.update(issues).set({ status: "in_progress" }).where(eq(issues.id, issueId)).returning();
  expect(current.statusVersion).toBeGreaterThan(parent.statusVersion);
  const deps = createHeartbeatQueueTestDependencies(db);
  deps.getAgent.mockResolvedValue(agent);
  await createHeartbeatQueue(db, deps).startNextQueuedRunForAgent(agent.id);
  expect(deps.executeRun).not.toHaveBeenCalled();
  expect((await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run.id)))[0])
    .toMatchObject({ status: "cancelled", errorCode: "stale_parent_completion" });
  expect((await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, wake.id)))[0].status).toBe("skipped");
});

it("offers scarce capacity to the agent with the most urgent task first", async () => {
  const low = await seed("LOW", 1, 1);
  const urgent = await seed("URG", 1, 1);
  const old = await seed("OLD", 1, 1);
  await db.update(issues).set({ priority: "low" }).where(eq(issues.id, low.runs[0].issueId!));
  await db.update(issues).set({ priority: "critical" }).where(eq(issues.id, urgent.runs[0].issueId!));
  await db.update(issues).set({ priority: "low" }).where(eq(issues.id, old.runs[0].issueId!));
  await db.update(heartbeatRuns).set({ createdAt: new Date(Date.now() - 2 * 60 * 60_000) })
    .where(eq(heartbeatRuns.id, old.runs[0].id));
  const byId = new Map([low, urgent, old].map(f => [f.agent.id, f.agent]));
  const deps = createHeartbeatQueueTestDependencies(db);
  deps.getAgent.mockImplementation(async (id: string) => byId.get(id)!);
  const started: string[] = [];
  deps.executeRun.mockImplementation(async (id: string) => { started.push(id); });
  await createHeartbeatQueue(db, deps).resumeQueuedRunsAfterDrain();
  await vi.waitFor(() => expect(started.length).toBeGreaterThanOrEqual(3));
  const mine = started.filter(id => [low, urgent, old].some(f => f.runs[0].id === id));
  expect(mine).toEqual([urgent, old, low].map(f => f.runs[0].id));
});
