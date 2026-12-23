import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { runInNewContext } from "node:vm";
import test from "node:test";

// codex-acp reports a prompt's `usage` from the last model request only. The
// Paperclip patch must report the session's running total minus its total when
// the prompt started (codex-usage-cumulative-v1).
const require = createRequire(new URL("../packages/paperclip-runner/package.json", import.meta.url));
const source = readFileSync(require.resolve("@agentclientprotocol/codex-acp"), "utf8");
const start = source.indexOf("// paperclip:prompt-usage-begin");
const end = source.indexOf("// paperclip:prompt-usage-end");
assert.ok(start >= 0 && end > start, "installed Codex ACP must contain the prompt usage patch");
const helpers = runInNewContext(
  source.slice(start, end) + "\n({ paperclipBeginPromptUsage, paperclipRecordPromptUsage })",
);

// Mirrors the unpatched toTokenCount(): inputTokens excludes cached input.
const count = (input, cached, output, reasoning = 0) => ({
  totalTokens: input + output, inputTokens: input - cached, cachedInputTokens: cached, outputTokens: output, reasoningOutputTokens: reasoning,
});
function session(total = null) {
  const state = { lastTokenUsage: null, totalTokenUsage: total };
  return {
    state,
    begin() { state.lastTokenUsage = null; helpers.paperclipBeginPromptUsage(state); },
    // One model request: total grows by `last`, as Codex reports it.
    request(last, total) { state.lastTokenUsage = last; state.totalTokenUsage = total; helpers.paperclipRecordPromptUsage(state); },
    usage() { return JSON.parse(JSON.stringify(state.paperclipPromptUsage ?? null)); },
  };
}

test("several model requests in one prompt add up to the prompt's own usage", () => {
  const s = session(count(1000, 400, 50));
  s.begin();
  s.request(count(100, 50, 10), count(1100, 450, 60));
  s.request(count(150, 100, 20), count(1250, 550, 80));
  s.request(count(30, 0, 5), count(1280, 550, 85));
  assert.deepEqual(s.usage(), { totalTokens: 315, inputTokens: 130, cachedInputTokens: 150, outputTokens: 35, reasoningOutputTokens: 0 });
});

test("a second prompt in the same process starts from the previous prompt's total", () => {
  const s = session(count(1000, 400, 50));
  s.begin();
  s.request(count(100, 50, 10), count(1100, 450, 60));
  s.begin();
  assert.equal(s.usage(), null, "a prompt with no model request has no usage");
  s.request(count(40, 0, 4), count(1140, 450, 64));
  assert.deepEqual(s.usage(), { totalTokens: 44, inputTokens: 40, cachedInputTokens: 0, outputTokens: 4, reasoningOutputTokens: 0 });
});

test("resume in a new process without a known total uses the first update's total minus its last request", () => {
  const s = session(null);
  s.begin();
  s.request(count(100, 50, 10), count(5100, 2050, 460));
  assert.deepEqual(s.usage(), { totalTokens: 110, inputTokens: 50, cachedInputTokens: 50, outputTokens: 10, reasoningOutputTokens: 0 });
  s.request(count(20, 0, 2), count(5120, 2050, 462));
  assert.deepEqual(s.usage(), { totalTokens: 132, inputTokens: 70, cachedInputTokens: 50, outputTokens: 12, reasoningOutputTokens: 0 });
});

test("an update replayed while loading the session never counts the previous turn", () => {
  const s = session(null);
  // loadSession replays the previous turn's final update before any prompt.
  s.request(count(100, 50, 10), count(5100, 2050, 460));
  assert.equal(s.usage(), null);
  s.begin();
  assert.equal(s.usage(), null);
  s.request(count(20, 0, 2), count(5120, 2050, 462));
  assert.deepEqual(s.usage(), { totalTokens: 22, inputTokens: 20, cachedInputTokens: 0, outputTokens: 2, reasoningOutputTokens: 0 });
});

test("a cancelled prompt keeps what its requests used; one that never started a request has none", () => {
  const s = session(count(1000, 400, 50));
  s.begin();
  s.request(count(100, 0, 10), count(1100, 400, 60));
  assert.equal(s.usage().totalTokens, 110);
  s.begin();
  assert.equal(s.usage(), null);
});

test("a total that goes down yields no usage rather than a wrong number", () => {
  const s = session(count(1000, 400, 50));
  s.begin();
  s.request(count(10, 0, 1), count(900, 400, 50));
  assert.equal(s.usage(), null);
});

test("the prompt responses report the prompt usage and the context gauge is unchanged", () => {
  assert.equal(source.split("this.buildPromptUsage(sessionState.paperclipPromptUsage ?? null)").length - 1, 4);
  assert.equal(source.includes("this.buildPromptUsage(sessionState.lastTokenUsage)"), false);
  assert.match(source, /const used = this\.sessionState\.lastTokenUsage\?\.totalTokens;/);
});
