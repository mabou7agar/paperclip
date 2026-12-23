import { describe, expect, it } from "vitest";
import { parseCodexJsonl } from "@paperclipai/adapter-codex-local/server";
import { normalizeAdapterRunUsage } from "../services/heartbeat/run-state.js";

// Three consecutive resumed runs of one Codex thread (production totals, 2026-12-22).
// turn.completed reports the thread's running total; each run starts from the total
// the thread had before it (codex-usage-cumulative-v1).
const turn = (input: number, cached: number, output: number) =>
  JSON.stringify({ type: "turn.completed", usage: { input_tokens: input + cached, cached_input_tokens: cached, output_tokens: output } }) + "\n";
const total = (input: number, cached: number, output: number) => ({ inputTokens: input + cached, cachedInputTokens: cached, outputTokens: output });

describe("Codex usage basis", () => {
  it("reports a resumed run's own tokens as per_run", () => {
    const parsed = parseCodexJsonl(turn(108828, 2715609, 10548), total(100340, 2369254, 9910));
    expect(parsed.usageBasis).toBe("per_run");
    expect(parsed.usage).toEqual({ inputTokens: 8488, cachedInputTokens: 346355, outputTokens: 638 });
  });

  it("keeps each run's own numbers after normalization with a previous run present", () => {
    const totals = [total(100340, 2369254, 9910), total(108828, 2715609, 10548), total(115619, 3083099, 11676)];
    const baselines = [{ inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 }, totals[0]!, totals[1]!];
    const runs = totals.map((t, i) => parseCodexJsonl(turn(t.inputTokens - t.cachedInputTokens, t.cachedInputTokens, t.outputTokens), baselines[i]));
    const normalized = runs.map((run, i) => normalizeAdapterRunUsage(run.usage, i ? runs[i - 1]!.usage : null, run.usageBasis));
    expect(normalized).toEqual(runs.map(run => run.usage));
    expect(normalized).toEqual([
      { inputTokens: 100340, cachedInputTokens: 2369254, outputTokens: 9910 },
      { inputTokens: 8488, cachedInputTokens: 346355, outputTokens: 638 },
      { inputTokens: 6791, cachedInputTokens: 367490, outputTokens: 1128 },
    ]);
  });
});
