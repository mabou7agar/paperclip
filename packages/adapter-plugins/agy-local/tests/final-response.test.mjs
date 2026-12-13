import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseAgyStream, execute, sessionCodec, testEnvironment } from '../src/server.js';

const ndjson = (...events) => events.map(event => JSON.stringify(event)).join('\n') + '\n';
const response = (overrides = {}) => ({ event: 'result', result: {
  status: 'SUCCESS', response: 'Source review: F1 remains open; no acceptance.',
  conversation_id: 'fixture-conversation', ...overrides,
} });

test('normal terminal response is explicit; thinking and intermediate output never become it', () => {
  const parsed = parseAgyStream(ndjson(
    { event: 'init', conversation_id: 'fixture-conversation' },
    { event: 'step_update', step_update: { step_type: 'agent_response', state: 'DONE',
      thinking_delta: 'PRIVATE_SENTINEL', text_delta: 'intermediate',
      usage: { input_tokens: 11, output_tokens: 3, thinking_tokens: 2, cache_read_tokens: 7 } } },
    response(),
  ));
  assert.equal(parsed.finalResponse, 'Source review: F1 remains open; no acceptance.');
  assert.equal(parsed.summary, parsed.finalResponse);
  assert.equal(parsed.conversationId, 'fixture-conversation');
  assert.deepEqual(parsed.usage, { inputTokens: 11, outputTokens: 5, cachedInputTokens: 7 });
  assert(!JSON.stringify(parsed).includes('PRIVATE_SENTINEL'));
});

test('partial, interrupted, error and malformed terminal outcomes are never marked final', () => {
  for (const reason of ['print_timeout', 'interrupted', 'error', '', {}, 1]) {
    assert.equal(parseAgyStream(ndjson(response({ finished_reason: reason }))).finalResponse, null);
  }
  for (const status of ['ERROR', 'FAILED', 'CANCELLED', 'success', '']) {
    assert.equal(parseAgyStream(ndjson(response({ status }))).finalResponse, null);
  }
  for (const value of ['', '  ', {}, null, 123]) {
    assert.equal(parseAgyStream(ndjson(response({ response: value }))).finalResponse, null);
  }
  assert.equal(parseAgyStream(ndjson(response(), { event: 'error', message: 'fatal' })).finalResponse, null);
});

test('legacy activity summary remains compatible but cannot publish a partial fallback', () => {
  const parsed = parseAgyStream(ndjson({ event: 'step_update', step_update: {
    step_type: 'agent_response', text_delta: 'Partial answer', thinking_delta: 'PRIVATE_SENTINEL',
  } }, response({ response: '' })));
  assert.equal(parsed.summary, 'Partial answer');
  assert.equal(parsed.finalResponse, null);
  assert.equal(parsed.succeeded, true);
  assert.equal(parseAgyStream('not-json\n{}\n').finalResponse, null);
});

test('benign tool denial followed by a normal final response preserves its access report', () => {
  const parsed = parseAgyStream(ndjson({ event: 'step_update', step_update: {
    step_type: 'tool', state: 'ERROR', error: 'permission denied',
  } }, response({ response: 'Tool access: shell denied; review remains blocked.' })));
  assert.equal(parsed.finalResponse, 'Tool access: shell denied; review remains blocked.');
});

async function fakeExecute(events, { exitCode = 0, resume = false, signal = false, stall = false, probeOnly = false } = {}) {
  const cwd = await mkdtemp(path.join(tmpdir(), 'paperclip-agy-publication-test-'));
  try {
    const command = path.join(cwd, 'fake-agy');
    // A deterministic local executable. Never invokes agy, any model, API or network.
    await writeFile(command, '#!/usr/bin/env node\nprocess.stdout.write(' +
      JSON.stringify(ndjson(...events)) + ',()=>{' + (signal ? 'process.kill(process.pid,"SIGTERM");' : stall ? 'setInterval(()=>{},1000);' : 'process.exitCode=' + exitCode + ';') + '});\n', { mode: 0o700 });
    if (probeOnly) return await testEnvironment({ adapterType: "agy_local", config: { command, model: "fixture-model" }, executionTarget: { kind: "local" } });
    const result = await execute({
      runId: '00000000-0000-4000-8000-000000000001',
      agent: { id: '00000000-0000-4000-8000-000000000002', companyId: '00000000-0000-4000-8000-000000000003', name: 'Synthetic fixture' },
      runtime: resume ? { sessionParams: { sessionId: 'fixture-conversation', cwd } } : {},
      config: { command, cwd, model: 'fixture-model', timeoutSec: stall ? 1 : 5, graceSec: 1, skipPermissions: false },
      context: { taskId: '00000000-0000-4000-8000-000000000004' },
      executionTarget: { kind: 'local' },
      onLog: async () => {},
    });
    return result;
  } finally { await rm(cwd, { recursive: true, force: true }); }
}

test('tools-only execution publishes through the existing Paperclip resolver and preserves the session', async () => {
  const result = await fakeExecute([response()], { resume: true });
  assert.equal(result.exitCode, 0);
  assert.deepEqual(result.resultJson.finalResponse, {
    disposition: 'final', text: 'Source review: F1 remains open; no acceptance.',
  });
  assert.equal(result.sessionId, 'fixture-conversation');
  assert.equal(result.sessionParams.sessionId, 'fixture-conversation');
  assert.equal(result.summary, 'Source review: F1 remains open; no acceptance.');
  assert.deepEqual(sessionCodec.serialize(result.sessionParams), result.sessionParams);
  assert.deepEqual(sessionCodec.deserialize(result.sessionParams), result.sessionParams);
  const { resolveHeartbeatRunResponse } = await import('/app/server/src/services/heartbeat-run-summary.ts');
  const resolved = resolveHeartbeatRunResponse({ resultJson: result.resultJson });
  assert.equal(resolved.text, result.summary);
  assert.equal(resolved.decision.commentAction, 'create');
  const again = resolveHeartbeatRunResponse({ resultJson: result.resultJson,
    existingComment: { id: 'existing-fixture-comment', body: result.summary } });
  assert.equal(again.decision.commentAction, 'reuse');
  assert.equal(again.decision.commentId, 'existing-fixture-comment');
});

test('nonzero process exit and partial completion cannot publish final text', async () => {
  const failed = await fakeExecute([response()], { exitCode: 1 });
  assert.equal(failed.exitCode, 1);
  assert.equal(failed.resultJson.finalResponse, undefined);
  const partial = await fakeExecute([response({ finished_reason: 'print_timeout' })]);
  assert.equal(partial.resultJson.finalResponse, undefined);
  assert.equal(partial.exitCode, 1);
  assert.match(partial.errorMessage, /ended early/);
});


test('cancelled or timed-out processes cannot publish a successful-looking terminal event', async () => {
  const cancelled = await fakeExecute([response()], { signal: true });
  assert.equal(cancelled.summary, 'Source review: F1 remains open; no acceptance.');
  assert.equal(cancelled.signal, 'SIGTERM');
  assert.equal(cancelled.exitCode, 1);
  assert(cancelled.errorMessage);
  assert.equal(cancelled.resultJson.finalResponse, undefined);
  const timed = await fakeExecute([response()], { stall: true });
  assert.equal(timed.summary, 'Source review: F1 remains open; no acceptance.');
  assert.equal(timed.timedOut, true);
  assert.equal(timed.resultJson.finalResponse, undefined);
});


test('unknown finish reasons stay compatible activity-only, not failed or publishable', async () => {
  const unknown = await fakeExecute([response({ finished_reason: 'future_normal_finish' })]);
  assert.equal(unknown.exitCode, 0);
  assert.equal(unknown.errorMessage, null);
  assert.equal(unknown.resultJson.finalResponse, undefined);
});

test('connection checks require a complete explicit final response (fake CLI, no provider)', async () => {
  const normal = await fakeExecute([response()], { probeOnly: true });
  assert.equal(normal.status, 'pass');
  for (const result of [response({ finished_reason: 'print_timeout' }), response({ finished_reason: 'future_normal_finish' }), response({ response: '' })]) {
    const probe = await fakeExecute([result], { probeOnly: true });
    assert.equal(probe.status, 'fail');
    assert(!probe.checks.some(check => check.code === 'agy_hello_probe_passed'));
  }
});
