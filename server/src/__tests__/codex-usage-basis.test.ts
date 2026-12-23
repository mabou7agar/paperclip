import { describe, expect, it } from "vitest";
import { parseCodexJsonl } from "@paperclipai/adapter-codex-local/server";
import { normalizeAdapterRunUsage } from "../services/heartbeat/run-state.js";

// Running totals from three consecutive resumed runs of one Codex thread (production, 2026-12-22).
const turn = (input: number, cached: number, output: number) =>
  JSON.stringify({ type: "turn.completed", usage: { input_tokens: input + cached, cached_input_tokens: cached, output_tokens: output } }) + "\n";

describe("Codex usage basis", () => {
  it("declares turn.completed usage as session totals", () => {
    const parsed = parseCodexJsonl(turn(100340, 2369254, 9910));
    expect(parsed.usageBasis).toBe("session_cumulative");
  });

  it("counts only the increase between runs of the same session", () => {
    const runs = [turn(100340, 2369254, 9910), turn(108828, 2715609, 10548), turn(115619, 3083099, 11676)]
      .map(line => parseCodexJsonl(line).usage);
    const deltas = runs.map((usage, i) => normalizeAdapterRunUsage(usage, i ? runs[i - 1] : null, "session_cumulative"));
    expect(deltas).toEqual([
      { inputTokens: 100340, cachedInputTokens: 2369254, outputTokens: 9910 },
      { inputTokens: 8488, cachedInputTokens: 346355, outputTokens: 638 },
      { inputTokens: 6791, cachedInputTokens: 367490, outputTokens: 1128 },
    ]);
  });
});
