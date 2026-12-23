import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { AdapterUsageCheckpoint, UsageSummary } from "@paperclipai/adapter-utils";
import { execute, sessionCodec } from "@paperclipai/adapter-codex-local/server";
import { resolveHeartbeatAdapterSession } from "../services/heartbeat/session-preparation.js";
import { resolveNextSessionState } from "../services/heartbeat/run-state.js";
import { buildEffectiveRunSessionConfigMetadata } from "../services/heartbeat.js";
import { attachPaperclipSessionMetadataToSessionParams, resolveTaskSessionConfigFreshness } from "../services/heartbeat/workspaces.js";
import { priceCodexReceipt } from "../services/codex-pricing.js";

// A resumed Codex CLI run must report only its own tokens (codex-usage-cumulative-v1).
// The fake CLI keeps a real session index and rollout in CODEX_HOME and, like the
// real one, reports the session's RUNNING TOTAL in `turn.completed`.
const roots: string[] = [];
afterEach(async () => { vi.unstubAllEnvs(); await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true }))); });

const FAKE = (control: string) => `#!/usr/bin/env node
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const home = process.env.CODEX_HOME, args = process.argv.slice(2), resume = args.includes('resume');
fs.readFileSync(0, 'utf8');
// One model request: "input,cached,output" from the control file.
const [i, c, o] = fs.readFileSync(${JSON.stringify(control)}, 'utf8').trim().split(',').map(Number);
const db = new DatabaseSync(path.join(home, 'state_5.sqlite'));
db.exec('CREATE TABLE IF NOT EXISTS threads (id TEXT PRIMARY KEY, rollout_path TEXT, history_mode TEXT)');
let id, rollout, total = { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0 };
if (resume) {
  id = args[args.length - 2];
  rollout = db.prepare('SELECT rollout_path FROM threads WHERE id = ?').get(id).rollout_path;
  const lines = fs.readFileSync(rollout, 'utf8').split('\\n').filter(l => l.includes('"total_token_usage"'));
  if (lines.length) total = JSON.parse(lines[lines.length - 1]).payload.info.total_token_usage;
} else {
  id = crypto.randomUUID();
  fs.mkdirSync(path.join(home, 'sessions'), { recursive: true });
  rollout = path.join(fs.realpathSync(home), 'sessions', 'rollout-test-' + id + '.jsonl');
  fs.writeFileSync(rollout, JSON.stringify({ type: 'session_meta', payload: { id } }) + '\\n');
  db.prepare('INSERT INTO threads VALUES (?, ?, ?)').run(id, rollout, 'legacy');
}
db.close();
total = { input_tokens: total.input_tokens + i, cached_input_tokens: total.cached_input_tokens + c, output_tokens: total.output_tokens + o };
fs.appendFileSync(rollout, JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: total } } }) + '\\n');
console.log(JSON.stringify({ type: 'thread.started', thread_id: id }));
console.log(JSON.stringify({ type: 'turn.completed', usage: total }));
`;

async function setup() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "codex-cli-resumed-usage-")); roots.push(root);
  vi.stubEnv("PAPERCLIP_HOME", path.join(root, "paperclip")); vi.stubEnv("PAPERCLIP_INSTANCE_ID", "resumed-usage");
  const cwd = path.join(root, "workspace"); await fs.mkdir(cwd);
  const command = path.join(root, "codex"), control = path.join(root, "control");
  await fs.writeFile(command, FAKE(control)); await fs.chmod(command, 0o755);
  const home = path.join(root, "home"), provider = path.join(home, "provider"); await fs.mkdir(provider, { recursive: true });
  await fs.writeFile(path.join(provider, "auth.json"), JSON.stringify({ tokens: { account_id: "account", access_token: "t" }, last_refresh: "2026-11-10T16:00:00Z" }));
  const config = { engine: "cli", command, cwd, model: "gpt-6.1-sol", env: { HOME: home, CODEX_HOME: provider, OPENAI_API_KEY: "sk-test" },
    managedAiConnection: { sessionIdentity: "account:epoch:0", identity: "account-token-identity" }, paperclipRuntimeSkills: [] };
  const checkpoints: AdapterUsageCheckpoint[] = [];
  const identity = "account:epoch:0", task = "task-one";
  let saved: Record<string, unknown> | null = null, savedId: string | null = null;
  // Same preparation the heartbeat does before a resume (checked provenance), then
  // the same persistence of the result, so the next run resumes the real session.
  const run = async (tokens: string, resume: boolean) => {
    await fs.writeFile(control, tokens); checkpoints.length = 0;
    const metadata = await buildEffectiveRunSessionConfigMetadata({ adapterType: "codex_local", effectiveAdapterConfig: config, managedAiHome: home,
      agentRuntimeConfig: {}, agentConfigRevision: null, issueOverrides: null, workspaceConfig: { cwd }, environment: {},
      environmentEnv: null, projectEnv: null, routineEnv: null, runtimeSkills: [] });
    const stored = resume ? saved : null;
    const taskSession = stored ? { id: "checked-task-session", companyId: "company-one", agentId: "agent-one", adapterType: "codex_local", taskKey: task,
      sessionParamsJson: stored, sessionDisplayId: savedId } : null;
    const decoded = sessionCodec.deserialize(stored);
    const freshness = resolveTaskSessionConfigFreshness({ hasTaskSession: Boolean(stored), configuredModel: "gpt-6.1-sol", taskSessionParams: stored, configMetadata: metadata });
    const context = { issueId: task };
    const prepared = await resolveHeartbeatAdapterSession({
      agent: { id: "agent-one", companyId: "company-one", adapterType: "codex_local" },
      task: { context, taskKey: task, issueId: task, continuationSummary: null, executionContinuation: null },
      session: { runtime: { sessionId: resume ? savedId : null }, taskSession, sessionCodec, explicitResumeSessionDisplayId: null,
        runtimeSessionParams: decoded, managedAiRuntime: { sessionIdentity: identity, identity: "account-token-identity" },
        prepared: { sessionConfigMetadata: metadata, sessionConfigFreshness: freshness, resetTaskSession: freshness.reset,
          taskSessionForRun: freshness.reset ? null : taskSession, previousSessionParams: decoded } },
      workspace: { latestWorkspaceConfigMetadata: { version: 1, categories: [] }, workspaceConfigFreshness: {},
        reusedExecutionWorkspace: false, resolvedWorkspaceReusePolicy: { shouldRefreshWorkspaceConfigSnapshot: false },
        persistedExecutionWorkspace: null, runtimeWorkspaceWarnings: [], requestedShouldReuseExisting: false,
        workspaceReuseRequest: { requestedExecutionWorkspaceId: null } },
      evaluateSessionCompaction: async () => ({ rotate: false }),
    } as unknown as Parameters<typeof resolveHeartbeatAdapterSession>[0]);
    const result = await execute({ runId: `run-${Math.random()}`, agent: { id: "agent-one", companyId: "company-one", name: "Sol", adapterType: "codex_local", adapterConfig: {} },
      runtime: prepared.runtimeForAdapter, config, sessionConfigFingerprint: metadata.fingerprint, context, onLog: async () => {},
      onUsage: async receipt => { checkpoints.push(receipt); } });
    const persisted = resolveNextSessionState({ adapterType: "codex_local", codec: sessionCodec, adapterResult: result,
      outcome: result.exitCode === 0 && !result.errorMessage ? "succeeded" : "failed", previousParams: decoded,
      previousDisplayId: savedId, previousLegacySessionId: resume ? savedId : null });
    if (result.exitCode === 0) { saved = attachPaperclipSessionMetadataToSessionParams(persisted.params, "gpt-6.1-sol", metadata); savedId = result.sessionId ?? null; }
    return { result, checkpoints: [...checkpoints] };
  };
  return { root, run, rolloutOf: async () => { const db = new (await import("node:sqlite")).DatabaseSync(path.join(String((saved as Record<string, unknown>).codexHome), "state_5.sqlite"), { readOnly: true });
    try { return (db.prepare("SELECT rollout_path FROM threads WHERE id = ?").get(savedId!) as { rollout_path: string }).rollout_path; } finally { db.close(); } } };
}

const usageOf = (r: { usage?: UsageSummary | undefined }) => r.usage && { in: r.usage.inputTokens, cached: r.usage.cachedInputTokens, out: r.usage.outputTokens };

it("a resumed run reports only its own tokens, in checkpoints and in the final result", async () => {
  const { run } = await setup();
  const first = await run("1000,400,50", false);
  expect(first.result.exitCode, first.result.errorMessage ?? "").toBe(0);
  expect(usageOf(first.result)).toEqual({ in: 600, cached: 400, out: 50 }); // fresh: from zero
  expect(first.result.usageBasis).toBe("per_run");
  expect(first.result.sessionId).toBeTruthy();

  const second = await run("300,100,20", true);
  expect(second.result.exitCode, second.result.errorMessage ?? "").toBe(0);
  expect(second.result.sessionId).toBe(first.result.sessionId);
  // Session total is 1300/500/70 — the run's own usage is the difference only.
  expect(usageOf(second.result)).toEqual({ in: 200, cached: 100, out: 20 });
  expect(second.result.usageComplete).not.toBe(false);
  expect(second.result.usageBasis).toBe("per_run");
  // The last live checkpoint agrees with the final result (same baseline).
  const last = second.checkpoints.at(-1)!;
  expect(usageOf(last)).toEqual(usageOf(second.result));
  expect(last.usageBasis).toBe("per_run");

  // Resumed twice: the second resume starts from the first resume's end total.
  const third = await run("50,0,5", true);
  expect(usageOf(third.result)).toEqual({ in: 50, cached: 0, out: 5 });
});

it("alternating CLI and ACP on one session never charges the CLI run for the ACP prompt", async () => {
  const { run, rolloutOf } = await setup();
  const first = await run("1000,400,50", false);
  // An ACP prompt on the same Codex thread adds its requests to the same rollout total.
  const rollout = await rolloutOf();
  await fs.appendFile(rollout, JSON.stringify({ type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 5000, cached_input_tokens: 4000, output_tokens: 300 } } } }) + "\n");
  const second = await run("300,100,20", true);
  expect(second.result.exitCode, second.result.errorMessage ?? "").toBe(0);
  // ACP prompt took the total from 1000/400/50 to 5000/4000/300; the CLI run adds 300/100/20 on top of that.
  expect(usageOf(second.result)).toEqual({ in: 200, cached: 100, out: 20 });
});

it("metered pricing from the resumed run's receipt equals the price of its own tokens only", async () => {
  const { run } = await setup();
  const first = await run("1000,400,50", false);
  const second = await run("300,100,20", true);
  const receipt = (usage: { inputTokens: number; cachedInputTokens: number; outputTokens: number }): AdapterUsageCheckpoint => ({
    ...second.checkpoints.at(-1)!, usage, complete: true, provider: "openai", biller: "openai", billingType: "metered_api", model: "gpt-6.1-sol",
    usageBasis: "per_run", costUsd: null, pricingContext: undefined,
  } as AdapterUsageCheckpoint);
  const price = (usage: { inputTokens: number; cachedInputTokens: number; outputTokens: number }) => priceCodexReceipt(receipt(usage));
  const own = priceCodexReceipt(receipt({ inputTokens: second.result.usage!.inputTokens, cachedInputTokens: second.result.usage!.cachedInputTokens ?? 0, outputTokens: second.result.usage!.outputTokens }));
  // The receipt settles from the run's own 200 new + 100 cached input, 20 output...
  expect(own.costStatus).toBe("estimated");
  expect(own.usageBasis).toBe("per_run");
  expect(own.costUsdExact).toBe(price({ inputTokens: 200, cachedInputTokens: 100, outputTokens: 20 }).costUsdExact);
  // ...and not from the whole session total (800 new + 500 cached input, 70 output).
  expect(Number(own.costUsdExact)).toBeLessThan(Number(price({ inputTokens: 800, cachedInputTokens: 500, outputTokens: 70 }).costUsdExact));
});

it("a resumed run whose starting total cannot be established reports usage as incomplete, never the session total", async () => {
  const { run, rolloutOf } = await setup();
  await run("1000,400,50", false);
  // The session's latest usage event carries only the last request, no running total.
  await fs.appendFile(await rolloutOf(), JSON.stringify({ type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { input_tokens: 20, cached_input_tokens: 0, output_tokens: 1 } } } }) + "\n");
  const second = await run("300,100,20", true);
  expect(second.result.exitCode, second.result.errorMessage ?? "").toBe(0);
  expect(second.result.usageComplete).toBe(false);
  expect(usageOf(second.result)).not.toEqual({ in: 800, cached: 500, out: 70 }); // the session total
  expect(usageOf(second.result)).not.toEqual({ in: 200, cached: 100, out: 20 }); // nor a guessed delta
  const last = second.checkpoints.at(-1);
  expect(last, "a live checkpoint must have been reported").toBeDefined();
  expect(last!.complete).toBe(false);
  expect(usageOf(last!)).not.toEqual({ in: 800, cached: 500, out: 70 });
});
