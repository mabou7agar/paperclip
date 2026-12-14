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

const GiB = 1024 ** 3;
const free = { hostTotal: 48 * GiB, hostCpus: 12, idleCpus: 11, cpuLimit: 10, cpuUsed: 1,
  hostAvailable: 30 * GiB, memoryLimit: 20 * GiB, memoryUsed: 4 * GiB };
it("reserves host and container headroom and shares burst capacity", async () => {
  const ceiling = (patch: Partial<typeof free>) => capacity.admissionCeiling({ ...free, ...patch }, 2);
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
