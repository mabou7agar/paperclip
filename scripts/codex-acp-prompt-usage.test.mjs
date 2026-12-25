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

// The real notification handler from the installed bundle, with the real
// toTokenCount(), so a test goes through the same path as a live update.
const toTokenCountSource = source.match(/^function toTokenCount\(.*?^}\n/ms)?.[0];
const handlerSource = source.match(/^  handleTokenUsageUpdated\(params\) \{.*?^  \}\n/ms)?.[0];
assert.ok(toTokenCountSource && handlerSource, "installed Codex ACP must contain toTokenCount and handleTokenUsageUpdated");
const handlerClass = runInNewContext(
  `${source.slice(start, end)}\n${toTokenCountSource}\n(class { ${handlerSource} })`,
);
const raw = (input, cached, output, reasoning = 0) => ({
  totalTokens: input + output, inputTokens: input, cachedInputTokens: cached, outputTokens: output, reasoningOutputTokens: reasoning,
});
function liveSession(total = null) {
  // A known starting total is an earlier accepted update of this session.
  const sessionState = { lastTokenUsage: null, totalTokenUsage: total, paperclipAcceptedTotal: total, currentTurnId: null };
  const handler = new handlerClass(); handler.sessionState = sessionState;
  return {
    sessionState,
    // What prompt() does before the model runs.
    beginPrompt() { sessionState.currentTurnId = null; sessionState.lastTokenUsage = null; helpers.paperclipBeginPromptUsage(sessionState); },
    turnStarted(id) { sessionState.currentTurnId = id; },
    update(turnId, last, total) { handler.handleTokenUsageUpdated({ turnId, tokenUsage: { last, total, modelContextWindow: 1000 } }); },
    usage() { return JSON.parse(JSON.stringify(sessionState.paperclipPromptUsage ?? null)); },
  };
}

// Mirrors the unpatched toTokenCount(): inputTokens excludes cached input.
const count = (input, cached, output, reasoning = 0) => ({
  totalTokens: input + output, inputTokens: input - cached, cachedInputTokens: cached, outputTokens: output, reasoningOutputTokens: reasoning,
});
function session(total = null) {
  const state = { lastTokenUsage: null, totalTokenUsage: total, paperclipAcceptedTotal: total };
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

test("real handler: a previous turn's update replayed after the prompt began is not counted", () => {
  const s = liveSession(null);
  s.beginPrompt();
  // The resumed session replays the previous turn's last update (turn t0) after the prompt started.
  s.update("t0", raw(100, 50, 10), raw(5100, 2050, 460));
  assert.equal(s.usage(), null, "replay before turn/started is dropped");
  s.turnStarted("t1");
  s.update("t0", raw(100, 50, 10), raw(5100, 2050, 460));
  assert.equal(s.usage(), null, "replay after turn/started but for another turn is dropped");
  s.update("t1", raw(20, 0, 2), raw(5120, 2050, 462));
  // First counted update has no known start: its total minus its own last request.
  assert.deepEqual(s.usage(), { totalTokens: 22, inputTokens: 20, cachedInputTokens: 0, outputTokens: 2, reasoningOutputTokens: 0 });
});

test("real handler: genuine updates of the current turn are all counted once a start total is known", () => {
  const s = liveSession(count(1000, 400, 50));
  s.beginPrompt();
  s.turnStarted("t1");
  s.update("t1", raw(100, 50, 10), raw(1100, 450, 60));
  s.update("t1", raw(150, 100, 20), raw(1250, 550, 80));
  assert.deepEqual(s.usage(), { totalTokens: 280, inputTokens: 100, cachedInputTokens: 150, outputTokens: 30, reasoningOutputTokens: 0 });
});

test("real handler: a previous turn's update replayed during a prompt does not move the next prompt's start", () => {
  // Input only. Start 100; turn t1 reaches 120; t0's last update (total 100) is replayed before t1 completes.
  const s = liveSession(count(100, 0, 0));
  s.beginPrompt();
  s.turnStarted("t1");
  s.update("t1", raw(20, 0, 0), raw(120, 0, 0));
  assert.equal(s.usage().inputTokens, 20);
  s.update("t0", raw(100, 0, 0), raw(100, 0, 0));
  assert.equal(s.usage().inputTokens, 20, "the replay is not counted");
  // Next prompt must start from 120, not from the replayed 100.
  s.beginPrompt();
  assert.equal(s.usage(), null);
  s.turnStarted("t2");
  s.update("t2", raw(10, 0, 0), raw(130, 0, 0));
  assert.equal(s.usage().inputTokens, 10, "t1's 20 tokens are not charged again to t2");
});
