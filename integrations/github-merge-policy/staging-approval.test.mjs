import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import {
  bundleHash, evaluateStagingApproval, validateStagingPolicy, verifyStagingDecisionAtUse,
} from "./staging-approval.mjs";
import { classifyStagingChange, isLiteralPhpArray } from "./staging-classify.mjs";
import {
  LEDGER_INTEGRITY_MISMATCH, LedgerIntegrityError, attemptKey, createMemoryLedger, gateIdentity, invalidate, readLedger,
  recordAttempt,
} from "./staging-ledger.mjs";
import { evidenceVocabulary, rulesHashFor, sanitizeEvidence } from "./staging-sanitize.mjs";
import {
  BINDING_FIELDS, githubChecksSource, paperclipReviewSource, receiptBinding, resolveReceipt, runnerJobSource,
} from "./staging-sources.mjs";

// Fail-closed tests 1-28 from the OSA-783 synthesis §3.6, plus unit tests for
// the classifier, sanitizer, sources and ledger. All fixtures are synthetic.
const repository = "osarh-admin/osarh-pro";
const companyId = "company-1";
const H = "b".repeat(40);
const J = "c".repeat(40);
const B1 = "a".repeat(40);
const B2 = "d".repeat(40);
const MB = "e".repeat(40);
const TREE = "f".repeat(40);
const LANG = "<?php\n\nreturn [\n    // Greeting\n    'welcome' => 'مرحبا :name',\n    'nested' => ['ok' => \"Done\"],\n];\n";

const policy = validateStagingPolicy({
  mode: "dry_run",
  policyVersion: "staging-v1",
  companyId,
  stagingHost: "osarh.xyz",
  suites: {
    unit: { suiteId: "i18n-parity", suiteRevision: "r1", requiredCases: ["key_parity", "placeholder_parity"] },
    http_browser: { suiteId: "i18n-render", suiteRevision: "r1", requiredCases: ["rtl_dir", "key_rendered"] },
    negative: { suiteId: "i18n-fallback", suiteRevision: "r1", requiredCases: ["missing_key_fallback"] },
  },
  targets: [{
    repository,
    baseRef: "production",
    issueIds: ["issue-1"],
    requiredChecks: ["test"],
    reviewStages: [
      { stage: "independent", reviewerIds: ["security-reviewer"], independent: true, provider: "openai" },
      { stage: "claude_acp", reviewerIds: ["tech-lead"], independent: false, provider: "anthropic" },
    ],
  }],
});

const vocabulary = evidenceVocabulary(policy.suites);
const tuple = { repository, prNumber: 7, headSha: H, baseSha: B1, mergeBaseSha: MB, treeSha: TREE };

function basePr() {
  return {
    repository, number: 7, baseRef: "production", baseSha: B1, headSha: H, mergeBaseSha: MB, treeSha: TREE,
    state: "OPEN", draft: false, hasUnresolvedThreads: false, filesComplete: true,
    githubChecks: [{ name: "test", conclusion: "success" }],
    requiredGithubChecks: [{ name: "test", appPinned: false }],
    files: [{ path: "source/lang/ar/messages.php", status: "modified", binary: false, headText: LANG }],
  };
}

function testReceipt(id, testClass, suite, overrides = {}) {
  return {
    kind: "test", class: testClass, suiteId: suite.suiteId, suiteRevision: suite.suiteRevision,
    executedCases: [...suite.requiredCases], skippedCases: [], failedCases: [], tests: suite.requiredCases.length,
    targetUrl: testClass === "unit" ? "https://buildfarm.invalid/run" : "https://osarh.xyz/ar",
    startedAt: "2026-12-13T10:10:00Z", endedAt: "2026-12-13T10:20:00Z", ...overrides, ref: `fixture:${id}`,
  };
}

// A review receipt bound to its native stage decision and the reviewer's run
// (OSA786-D-2). The provider is read from the run only.
function reviewReceipt(id, stage, actorId, provider) {
  return {
    kind: "review", stage,
    decision: { id: `decision-${id}`, stageId: `stage-${id}`, outcome: "accepted", actorId, runId: `run-${id}`, candidateSha: H },
    run: { id: `run-${id}`, agentId: actorId, provider },
  };
}

function baseReceipts() {
  const common = (id) => ({
    source: "fixture", ref: `fixture:${id}`, scope: { companyId, repository, issueId: "issue-1" },
    tuple: { ...tuple }, runId: `run-${id}`, environment: "fixture",
  });
  const receipts = {
    impl: { kind: "implementation", contributors: [{ actorId: "platform-engineer", provider: "anthropic" }] },
    ci: { kind: "ci", name: "test", conclusion: "success" },
    sec: reviewReceipt("sec", "independent", "security-reviewer", "openai"),
    acp: reviewReceipt("acp", "claude_acp", "tech-lead", "anthropic"),
    unit: testReceipt("unit", "unit", policy.suites.unit),
    browser: testReceipt("browser", "http_browser", policy.suites.http_browser),
    negative: testReceipt("negative", "negative", policy.suites.negative),
  };
  return Object.fromEntries(Object.entries(receipts).map(([id, body]) => [id, { ...common(id), ...body }]));
}

function sources(receipts, overrides = {}) {
  return {
    receipts: {
      fixture: {
        bindsBase: true,
        environment: "fixture",
        binds: [...BINDING_FIELDS],
        async resolve(id) {
          return receipts[id] ? structuredClone(receipts[id]) : null;
        },
      },
    },
    staging: {
      async resolve(ref) {
        return ref === "staging-att-1" ? {
          ref, host: "osarh.xyz", components: { app: H, assets: H, workers: H },
          generationBefore: 41, generationAfter: 41,
          intervalStart: "2026-12-13T10:00:00Z", intervalEnd: "2026-12-13T11:00:00Z",
        } : null;
      },
      async currentGeneration() {
        return 41;
      },
    },
    isolation: {
      async resolve(ref) {
        return ref === "isolation-att-1"
          ? { ref, generation: 41, coverage: ["outbound", "async", "data", "storage", "cache", "queue", "cleanup"] }
          : null;
      },
    },
    now: () => "2026-12-13T11:00:00Z",
    ...overrides,
  };
}

function seal(bundle) {
  return { ...bundle, bundleHash: bundleHash(bundle) };
}

function baseBundle() {
  const sanitized = sanitizeEvidence([
    { type: "counts", headSha: H, tests: 5, failures: 0, errors: 0, skipped: 0, durationMs: 1200 },
    {
      type: "test_assertions", class: "http_browser", suiteId: "i18n-render", headSha: H, alias: "syn-0a1b2c3d",
      durationMs: 900, assertions: [{ name: "rtl_dir", result: "passed", status: 200 }, { name: "key_rendered", result: "passed" }],
    },
  ], vocabulary);
  assert.deepEqual(sanitized.rejected, []);
  return seal({
    schema: "osarh.staging-evidence.v1",
    candidate: { ...tuple, baseRef: "production" },
    implementation: "fixture:impl",
    ci: ["fixture:ci"],
    reviews: ["fixture:sec", "fixture:acp"],
    tests: ["fixture:unit", "fixture:browser", "fixture:negative"],
    staging: { branchTipSha: H, deployRun: { runId: "123", headSha: H }, attestationRef: "staging-att-1" },
    isolation: { attestationRef: "isolation-att-1" },
    artifacts: sanitized.artifacts,
    sanitization: sanitized.receipt,
  });
}

// Builds a fixture, applies a change and returns the evaluation.
async function evaluate({ pr = basePr(), bundle = baseBundle(), receipts = baseReceipts(), trusted, ledger, change } = {}) {
  const fixture = { pr, bundle, receipts };
  if (change) change(fixture);
  return evaluateStagingApproval(policy, fixture.pr, fixture.bundle, trusted ?? sources(fixture.receipts), ledger);
}

async function refusedWith(expected, options) {
  const outcome = await evaluate(options);
  assert.equal(outcome.decision, "refused", JSON.stringify(outcome.reasons));
  assert.deepEqual(outcome.reasons, expected);
  return outcome;
}

test("1 stale head refuses with stale_head", async () => {
  await refusedWith(["stale_head"], { change: (f) => { f.pr.headSha = J; } });
});

test("2 base moved refuses with base_mismatch", async () => {
  await refusedWith(["base_mismatch"], { change: (f) => { f.pr.baseSha = B2; } });
});

test("3 B1 to B2 receipt replay refuses with receipt_tuple_mismatch", async () => {
  // The candidate is re-bound to base B2 and the bundle rehashed, but the
  // resolved receipts still carry base B1.
  // Receipts bound to another tuple are not counted, so the classes and CI
  // they would have covered are also reported missing.
  const outcome = await evaluate({
    change: (f) => {
      f.pr.baseSha = B2;
      f.bundle = seal({ ...f.bundle, candidate: { ...f.bundle.candidate, baseSha: B2 }, bundleHash: undefined });
    },
  });
  assert.equal(outcome.decision, "refused");
  assert.ok(outcome.reasons.includes("receipt_tuple_mismatch"), JSON.stringify(outcome.reasons));
  assert.ok(!outcome.reasons.includes("base_mismatch"));
});

test("4 unrelated or older staging SHA refuses with staging_sha_mismatch", async () => {
  for (const staging of [
    { branchTipSha: J, deployRun: { runId: "123", headSha: J }, attestationRef: "staging-att-1" },
    { branchTipSha: H, deployRun: { runId: "99", headSha: J }, attestationRef: "staging-att-1" },
  ]) {
    await refusedWith(["staging_sha_mismatch"], { change: (f) => { f.bundle = seal({ ...f.bundle, staging }); } });
  }
});

test("5 later deploy or generation change during the interval refuses with staging_interval_unproven", async () => {
  const receipts = baseReceipts();
  const changed = sources(receipts);
  const original = changed.staging.resolve;
  changed.staging.resolve = async (ref) => ({ ...(await original(ref)), generationAfter: 42 });
  await refusedWith(["staging_interval_unproven"], { trusted: changed, receipts });
  // A redeploy after the attested interval, seen by the live generation read.
  const redeployed = sources(receipts);
  redeployed.staging.currentGeneration = async () => 42;
  await refusedWith(["staging_interval_unproven"], { trusted: redeployed, receipts });
  // A staging test that ran outside the attested interval.
  await refusedWith(["staging_interval_unproven"], {
    change: (f) => { f.receipts.browser.startedAt = "2026-12-13T09:59:59Z"; },
  });
  // No interval contract at all (H-2 open).
  await refusedWith(["staging_interval_unproven"], {
    trusted: { ...sources(baseReceipts()), staging: undefined },
  });
});

test("6 Actions run for H that deployed J refuses with staging_interval_unproven", async () => {
  const receipts = baseReceipts();
  const changed = sources(receipts);
  const original = changed.staging.resolve;
  changed.staging.resolve = async (ref) => ({ ...(await original(ref)), components: { app: J, assets: J, workers: J } });
  await refusedWith(["staging_interval_unproven"], { trusted: changed, receipts });
  changed.staging.resolve = async (ref) => ({ ...(await original(ref)), components: { app: H, assets: J, workers: H } });
  await refusedWith(["staging_interval_unproven"], { trusted: changed, receipts });
});

test("7 missing class, skipped required case or zero tests refuses with test_class_missing", async () => {
  await refusedWith(["test_class_missing:negative"], {
    change: (f) => { f.bundle = seal({ ...f.bundle, tests: ["fixture:unit", "fixture:browser"], bundleHash: undefined }); },
  });
  await refusedWith(["test_class_missing:http_browser"], {
    change: (f) => { f.receipts.browser.skippedCases = ["rtl_dir"]; },
  });
  await refusedWith(["test_class_missing:unit"], { change: (f) => { f.receipts.unit.tests = 0; } });
  await refusedWith(["test_class_missing:unit"], {
    change: (f) => { f.receipts.unit.executedCases = ["key_parity"]; },
  });
  // A browser receipt against a host other than osarh.xyz is not staging evidence.
  await refusedWith(["test_class_missing:http_browser"], {
    change: (f) => { f.receipts.browser.targetUrl = "https://localhost/ar"; },
  });
});

test("8 mislabelled suiteId refuses with test_class_missing", async () => {
  await refusedWith(["test_class_missing:negative"], { change: (f) => { f.receipts.negative.suiteId = "smoke"; } });
});

test("9 failed test refuses with test_failed", async () => {
  await refusedWith(["test_failed:unit"], { change: (f) => { f.receipts.unit.failedCases = ["placeholder_parity"]; } });
});

test("10 each high-risk category, including renames into or out of one, refuses with high_risk", () => {
  const cases = [
    ["source/app/Http/Middleware/Authenticate.php", "high_risk:auth_permissions"],
    ["source/database/migrations/2026_01_01_create.php", "high_risk:db_migration"],
    ["source/Modules/Payment/Services/UrwayGateway.php", "high_risk:billing_payments"],
    ["source/app/Tenancy/TenantScope.php", "high_risk:tenant_isolation_data"],
    [".github/workflows/dev.yml", "high_risk:deployment_ci"],
    ["source/.env.example", "high_risk:credentials_env"],
    ["source/config/services.php", "high_risk:credentials_env"],
    ["source/composer.json", "high_risk:dependencies"],
  ];
  const lang = { path: "source/lang/ar/messages.php", status: "modified", binary: false, headText: LANG };
  for (const [path, reason] of cases) {
    for (const file of [
      { path, status: "modified", binary: false },
      { ...lang, status: "renamed", previousPath: path },
      { path, status: "renamed", previousPath: "source/lang/ar/messages.php", binary: false },
    ]) {
      const { refusals } = classifyStagingChange({ filesComplete: true, files: [file] });
      assert.ok(refusals.includes(reason), `${path} ${file.status} -> ${refusals}`);
    }
  }
});

test("11 executable PHP in a lang file refuses with high_risk:active_content", async () => {
  for (const headText of [
    "<?php\nreturn ['a' => env('SECRET')];\n",
    "<?php\nreturn ['a' => 'x' . $name];\n",
    "<?php\nsystem('id');\nreturn ['a' => 'b'];\n",
    "<?php\nreturn ['a' => \"hi $name\"];\n",
    "<?php\nreturn ['a' => 'b']; ?>\n<script>alert(1)</script>",
    "<?php\nreturn ['a' => PHP_VERSION];\n",
    "<?php\nreturn ['a' => fn () => 1];\n",
  ]) {
    await refusedWith(["high_risk:active_content"], { change: (f) => { f.pr.files[0].headText = headText; } });
  }
  assert.equal(isLiteralPhpArray(LANG), true);
});

test("12 unknown, binary, deleted or truncated diff refuses with unknown_category", async () => {
  for (const change of [
    (f) => { f.pr.filesComplete = false; },
    (f) => { f.pr.files = [{ path: "source/lang/ar/flag.bin", status: "modified", binary: false }]; },
    (f) => { f.pr.files[0].binary = true; },
    (f) => { f.pr.files[0].status = "removed"; },
    (f) => { delete f.pr.files[0].headText; },
    (f) => { f.pr.files = []; },
  ]) {
    await refusedWith(["unknown_category"], { change });
  }
});

test("13 secret, PII, unscanned artifact or scanner error refuses with evidence_not_sanitized", async () => {
  const withArtifacts = (artifacts, receipt) => (f) => {
    f.bundle = seal({ ...f.bundle, artifacts, sanitization: receipt ?? f.bundle.sanitization, bundleHash: undefined });
  };
  const good = baseBundle();
  const leaked = (value) => [{ ...good.artifacts[1], alias: value }];
  for (const [index, change] of [
    withArtifacts(leaked(["gh", "p_", "abcdefghijklmnopqrstuvwxyz0123"].join(""))),
    withArtifacts([{ ...good.artifacts[1], assertions: [{ name: "user@example.com", result: "passed" }] }]),
    withArtifacts([{ ...good.artifacts[0], note: "free text" }]),
    withArtifacts([...good.artifacts, { type: "counts", headSha: H, tests: 1, failures: 0, errors: 0, skipped: 0, durationMs: 1 }]),
    (f) => { f.bundle = { ...f.bundle, artifacts: [{ ...good.artifacts[0], tests: 10n }] }; },
    withArtifacts(good.artifacts, { ...good.sanitization, rulesHash: "0".repeat(64) }),
    (f) => { f.bundle = seal({ ...f.bundle, sanitization: undefined, bundleHash: undefined }); },
  ].entries()) {
    const outcome = await evaluate({ change });
    // A BigInt artifact cannot be scanned or hashed: a scanner error.
    assert.ok(outcome.reasons.includes("evidence_not_sanitized"), `${index} ${JSON.stringify(outcome.reasons)}`);
    assert.equal(outcome.decision, "refused");
  }
  for (const value of ["+966 55 123 4567", "4111 1111 1111 1111", "محمد", "1234567890", ["AK", "IA", "ABCDEFGHIJKLMNOP"].join("")]) {
    const result = sanitizeEvidence([{ type: "counts", headSha: H, tests: 1, failures: 0, errors: 0, skipped: 0, durationMs: 1, x: value }], vocabulary);
    assert.deepEqual(result.artifacts, []);
  }
  assert.ok(sanitizeEvidence([{ ...good.artifacts[1], alias: "syn-1234567890" }], vocabulary).rejected.length > 0);
});

test("14 changed bundle bytes refuse with bundle_hash_mismatch", async () => {
  await refusedWith(["bundle_hash_mismatch"], {
    change: (f) => { f.bundle = { ...f.bundle, staging: { ...f.bundle.staging, deployRun: { runId: "124", headSha: H } } }; },
  });
});

test("15 missing isolation attestation refuses with isolation_unproven", async () => {
  await refusedWith(["isolation_unproven"], { trusted: { ...sources(baseReceipts()), isolation: undefined } });
  const partial = sources(baseReceipts());
  partial.isolation = { resolve: async (ref) => ({ ref, generation: 41, coverage: ["outbound", "data"] }) };
  await refusedWith(["isolation_unproven"], { trusted: partial });
  const otherGeneration = sources(baseReceipts());
  const original = otherGeneration.isolation.resolve;
  otherGeneration.isolation.resolve = async (ref) => ({ ...(await original(ref)), generation: 40 });
  await refusedWith(["isolation_unproven"], { trusted: otherGeneration });
});

test("16 CI not clean refuses with ci_not_clean", async () => {
  for (const change of [
    (f) => { f.receipts.ci.conclusion = "failure"; },
    (f) => { f.pr.githubChecks = [{ name: "test", conclusion: "failure" }]; },
    (f) => { f.pr.requiredGithubChecks = [{ name: "test", appPinned: true }]; },
    (f) => { f.pr.hasUnresolvedThreads = true; },
    (f) => { f.bundle = seal({ ...f.bundle, ci: [], bundleHash: undefined }); },
  ]) {
    await refusedWith(["ci_not_clean"], { change });
  }
});

test("17 missing review refuses with review_missing:<stage>", async () => {
  await refusedWith(["review_missing:independent"], {
    change: (f) => { f.bundle = seal({ ...f.bundle, reviews: ["fixture:acp"], bundleHash: undefined }); },
  });
  await refusedWith(["review_missing:claude_acp"], { change: (f) => { f.receipts.acp.decision.outcome = "changes_requested"; } });
  await refusedWith(["review_missing:independent"], { change: (f) => { f.receipts.sec.decision.actorId = "someone-else"; f.receipts.sec.run.agentId = "someone-else"; } });
});

test("18 review on an older SHA after a new commit refuses with review_stale_sha", async () => {
  await refusedWith(["review_stale_sha"], { change: (f) => { f.receipts.sec.tuple.headSha = J; } });
});

test("19 reviewer sharing a provider with any contributor refuses with review_provider_not_independent", async () => {
  await refusedWith(["review_provider_not_independent"], {
    change: (f) => { f.receipts.impl.contributors.push({ actorId: "codex-worker", provider: "openai" }); },
  });
  await refusedWith(["review_provider_not_independent"], {
    change: (f) => { f.receipts.impl.contributors = [{ actorId: "tech-lead", provider: "openai" }]; },
  });
  await refusedWith(["review_provider_not_independent"], {
    change: (f) => { f.receipts.impl.contributors = [{ actorId: "worker", provider: "claude" }]; },
  });
  await refusedWith(["review_provider_not_independent"], {
    change: (f) => { f.bundle = seal({ ...f.bundle, implementation: undefined, bundleHash: undefined }); },
  });
});

test("20 revoked review refuses with review_revoked", async () => {
  for (const outcome of ["revoked", "dismissed"]) {
    await refusedWith(["review_revoked"], { change: (f) => { f.receipts.sec.decision.outcome = outcome; } });
  }
});

test("21 receipt from another repository, company or task refuses with receipt_unverifiable", async () => {
  for (const change of [
    (f) => { f.receipts.unit.scope.repository = "osarh-admin/osarh-app"; },
    (f) => { f.receipts.unit.scope.companyId = "company-2"; },
    (f) => { f.receipts.unit.scope.issueId = "issue-9"; },
    (f) => { f.receipts.unit.ref = "fixture:other"; },
    (f) => { f.receipts.unit.kind = "review"; },
    (f) => { f.bundle = seal({ ...f.bundle, tests: [...f.bundle.tests, "fixture:missing"], bundleHash: undefined }); },
    (f) => { f.bundle = seal({ ...f.bundle, ci: ["unknown:1"], bundleHash: undefined }); },
  ]) {
    const outcome = await evaluate({ change });
    assert.equal(outcome.decision, "refused");
    assert.ok(outcome.reasons.includes("receipt_unverifiable"), JSON.stringify(outcome.reasons));
  }
  // A bundle that embeds a receipt body instead of a reference is never read.
  const embedded = await evaluate({
    change: (f) => { f.bundle = seal({ ...f.bundle, ci: [f.receipts.ci], bundleHash: undefined }); },
  });
  assert.deepEqual(embedded.reasons, ["ci_not_clean", "receipt_unverifiable"]);
});

test("22 duplicate input returns the current decision and adds no entry", async () => {
  const ledger = createMemoryLedger();
  const first = await evaluate({ ledger });
  assert.equal(first.decision, "would_grant_dry_run");
  assert.equal(first.ledgerWrite, "appended");
  const second = await evaluate({ ledger });
  assert.equal(second.decision, "would_grant_dry_run");
  assert.deepEqual(second.reasons, []);
  assert.equal(second.ledgerWrite, "duplicate_input");
  // The stored would-grant outcome is entry 2, after its pending marker.
  assert.equal(second.duplicateOfAttempt, 2);
  assert.equal(second.inputsHash, first.inputsHash);
  assert.equal(second.storedOutcome, undefined);
  assert.equal(second.ledgerEntry, undefined);
  // One pending marker and one outcome from the first attempt; nothing more.
  const { entries } = await ledger.read(first.gateIdentity);
  assert.deepEqual(entries.map((entry) => entry.status), ["pending", "would_grant_dry_run"]);
});

test("23 two concurrent grants leave exactly one granted entry; the loser gets lost_grant_race and the winner", async () => {
  for (const sameInputs of [true, false]) {
    const ledger = createMemoryLedger();
    const identity = gateIdentity({ companyId, repository, prNumber: 7, baseRef: "production", headSha: H, baseSha: B1, gate: "g" });
    let evaluations = 0;
    const attempt = (inputsHash) => recordAttempt(ledger, identity, {
      inputsHash, dedupKey: attemptKey(inputsHash, "granted", []), policyVersion: "v1",
    }, async () => {
      evaluations += 1;
      await new Promise((resolve) => setImmediate(resolve));
      return { status: "granted", reasons: [] };
    });
    const [a, b] = await Promise.all([attempt("in-1"), attempt(sameInputs ? "in-1" : "in-2")]);
    const { entries } = await ledger.read(identity);
    assert.equal(entries.filter((entry) => entry.status === "granted").length, 1);
    const granted = entries.find((entry) => entry.status === "granted");
    const winner = [a, b].find((result) => result.write === "appended");
    const loser = [a, b].find((result) => result.write === "lost_grant_race");
    assert.ok(winner && loser && winner !== loser);
    assert.deepEqual(winner.entry, granted);
    assert.deepEqual(loser.winner, granted);
    assert.equal(loser.attempt, granted.attempt);
    assert.ok(evaluations >= 1);
  }
});

test("24 a policy-version change on a granted identity never grants twice", async () => {
  const ledger = createMemoryLedger();
  const identity = gateIdentity({ companyId, repository, prNumber: 7, baseRef: "production", headSha: H, baseSha: B1, gate: "g" });
  const grant = (policyVersion, inputsHash) => recordAttempt(ledger, identity,
    { policyVersion, inputsHash, dedupKey: attemptKey(inputsHash, "granted", []) },
    async () => ({ status: "granted", reasons: [] }));
  assert.equal((await grant("v1", "in-1")).entry.status, "granted");
  const second = await grant("v2", "in-2");
  assert.equal(second.write, "appended");
  assert.equal(second.entry.status, "refused");
  assert.deepEqual(second.entry.reasons, ["already_granted"]);
  await invalidate(ledger, identity, "head_moved", "2026-12-13T12:00:00Z");
  const third = await grant("v3", "in-3");
  assert.deepEqual(third.entry.reasons, ["invalidated"]);
  const { entries } = await ledger.read(identity);
  assert.equal(entries.filter((entry) => entry.status === "granted").length, 1);
  // A policy version is an attribute, not part of the identity.
  assert.equal(identity, gateIdentity({ companyId, repository, prNumber: 7, baseRef: "production", headSha: H, baseSha: B1, gate: "g" }));
  assert.equal(identity.length, 64);
});

test("25 head, base, force-push, revoked review or staging change between record and use refuses with stale_at_use", async () => {
  const receipts = baseReceipts();
  const decision = await evaluate({ receipts });
  assert.equal(decision.decision, "would_grant_dry_run");
  const bundle = baseBundle();
  const atUse = (pr, trusted) => verifyStagingDecisionAtUse(policy, decision, pr, bundle, trusted ?? sources(receipts));
  assert.deepEqual(await atUse(basePr()), { gate: "internal_low_risk_staging", decision: "current", reasons: [] });
  const stale = { gate: "internal_low_risk_staging", decision: "refused", reasons: ["stale_at_use"] };
  assert.deepEqual(await atUse({ ...basePr(), headSha: J }), stale);
  assert.deepEqual(await atUse({ ...basePr(), baseSha: B2 }), stale);
  // Force-push or rebase to a new head with the same tree.
  assert.deepEqual(await atUse({ ...basePr(), headSha: J, treeSha: TREE }), stale);
  const revoked = structuredClone(receipts);
  revoked.sec.decision.outcome = "revoked";
  assert.deepEqual(await atUse(basePr(), sources(revoked)), stale);
  const moved = sources(receipts);
  moved.staging.currentGeneration = async () => 42;
  assert.deepEqual(await atUse(basePr(), moved), stale);
  const unreadable = sources(receipts);
  unreadable.receipts.fixture.resolve = async () => { throw new Error("read failed"); };
  assert.deepEqual(await atUse(basePr(), unreadable), stale);
  assert.deepEqual(await verifyStagingDecisionAtUse({ ...policy, policyVersion: "staging-v2" }, decision, basePr(), bundle, sources(receipts)), stale);
});

test("26 the staging path never returns any admin_* state", async () => {
  const outcomes = [
    await evaluate(),
    await evaluate({ change: (f) => { f.pr.headSha = J; } }),
    await evaluate({ change: (f) => { f.pr.files = [{ path: "docs/guide.md", status: "modified", binary: false, documentPatchSafe: true }]; } }),
    await evaluate({ change: (f) => { f.pr.files[0].path = "source/app/Http/Controllers/HomeController.php"; } }),
    await evaluateStagingApproval({ ...policy, mode: "disabled" }, basePr(), baseBundle(), sources(baseReceipts())),
    await evaluate({ change: (f) => { f.pr.baseRef = "osarh-staging"; } }),
    await evaluate({ ledger: createMemoryLedger() }),
  ];
  for (const outcome of outcomes) {
    assert.ok(!/^admin/i.test(outcome.decision), outcome.decision);
    assert.ok(!JSON.stringify(outcome).includes("admin_"));
  }
  for (const file of ["staging-approval.mjs", "staging-classify.mjs", "staging-ledger.mjs", "staging-sanitize.mjs", "staging-sources.mjs"]) {
    const source = await readFile(new URL(file, import.meta.url), "utf8");
    assert.ok(!source.includes("admin_"), `${file} mentions an admin state`);
    // No write verbs on any GitHub request.
    assert.ok(!/--method",\s*"(?:POST|PUT|PATCH|DELETE)/.test(source), `${file} has a write call`);
  }
});

test("27 a docs-only PR is not_applicable_no_runtime_change, never a grant", async () => {
  const outcome = await evaluate({
    change: (f) => {
      f.pr.files = [{ path: "docs/guide.md", status: "modified", binary: false, documentPatchSafe: true }];
    },
  });
  assert.equal(outcome.decision, "not_applicable_no_runtime_change");
  assert.deepEqual(outcome.reasons, []);
  await refusedWith(["high_risk:active_content"], {
    change: (f) => { f.pr.files = [{ path: "docs/guide.md", status: "modified", binary: false, documentPatchSafe: false }]; },
  });
  await refusedWith(["unknown_category"], {
    change: (f) => { f.pr.files = [{ path: "source/resources/notes.md", status: "modified", binary: false, documentPatchSafe: true }]; },
  });
});

test("28 one all-holds fixture yields would_grant_dry_run", async () => {
  const outcome = await evaluate();
  assert.equal(outcome.decision, "would_grant_dry_run");
  assert.deepEqual(outcome.reasons, []);
  assert.deepEqual(outcome.requiredClasses, ["unit", "http_browser", "negative"]);
  assert.deepEqual(outcome.tuple, tuple);
  assert.match(outcome.inputsHash, /^[a-f\d]{64}$/);
  // JSON lang files are eligible when every value is a string literal.
  const json = await evaluate({
    change: (f) => {
      f.pr.files.push({ path: "source/lang/en.json", status: "modified", binary: false, headText: '{"a":"b","c":{"d":"e"}}' });
    },
  });
  assert.equal(json.decision, "would_grant_dry_run");
  await refusedWith(["high_risk:active_content"], {
    change: (f) => { f.pr.files = [{ path: "source/lang/en.json", status: "modified", binary: false, headText: '{"a":1}' }]; },
  });
});

test("disabled is the default and internal_record is not implemented", async () => {
  const { mode: _mode, ...rest } = policy;
  const disabled = validateStagingPolicy(rest);
  assert.equal(disabled.mode, "disabled");
  const outcome = await evaluateStagingApproval(disabled, basePr(), baseBundle(), sources(baseReceipts()));
  assert.deepEqual([outcome.decision, outcome.reasons], ["disabled", ["policy_disabled"]]);
  assert.throws(() => validateStagingPolicy({ ...policy, mode: "internal_record" }), /U-6/);
  assert.throws(() => validateStagingPolicy({ ...policy, targets: [{ ...policy.targets[0], reviewStages: [{ ...policy.targets[0].reviewStages[1] }] }] }));
});

// Read-only fakes of the three real sources over synthetic records.
function realSources({ decision = {}, issue = {}, runs } = {}) {
  const requests = [];
  const github = githubChecksSource({
    repository,
    request: async (args) => {
      requests.push(args);
      return { id: 151220190715, name: "test", head_sha: H, status: "completed", conclusion: "success", app: { slug: "github-actions" },
        pull_requests: [{ number: 7, head: { sha: H }, base: { sha: B1 } }] };
    },
  });
  const review = paperclipReviewSource({
    companyId,
    getJson: async (path) => (path.endsWith("/runs")
      ? runs ?? [{ runId: "run-1", agentId: "security-reviewer", adapterType: "codex_local", usageJson: { provider: "openai" } }]
      : { id: "issue-1", companyId, executionPolicy: { stages: [{ id: "stage-1" }] },
        executionState: { completedStageIds: ["stage-1"] }, ...issue }),
    readDecision: async (issueId, id) => ({
      id, companyId, issueId, stageId: "stage-1", stageType: "review", actorAgentId: "security-reviewer",
      outcome: "approved", createdByRunId: "run-1", ...decision,
    }),
  });
  const runner = runnerJobSource({ companyId, readJob: async (id) => ({ id, companyId, status: "succeeded", packetSha256: "0".repeat(64) }) });
  return { github, review, runner, requests };
}

const REAL_REFS = [["github_checks", "github", "151220190715"], ["paperclip_review", "review", "issue-1:decision-1"],
  ["runner_job", "runner", "00000000-0000-4000-8000-000000000000"]];

test("real trusted sources cannot bind base and are excluded (U-3)", async () => {
  const real = realSources();
  for (const [, key] of REAL_REFS) assert.equal(real[key].bindsBase, false);
  const resolved = await real.github.resolve("151220190715");
  assert.equal(resolved.tuple.headSha, H);
  assert.equal(resolved.tuple.baseSha, null);
  assert.equal((await real.review.resolve("issue-1:decision-1")).tuple.headSha, null);
  assert.equal((await real.runner.resolve("00000000-0000-4000-8000-000000000000")).tuple.headSha, null);
  assert.ok(real.requests.every((args) => args.includes("GET")));
  const scope = { companyId, repository, issueIds: ["issue-1"] };
  for (const [name, key, id] of REAL_REFS) {
    assert.deepEqual(await resolveReceipt({ [name]: real[key] }, `${name}:${id}`, scope), { reason: "receipt_unverifiable" });
  }
  // The evaluator therefore refuses any bundle that relies on them.
  const realOnly = { ...sources(baseReceipts()), receipts: { github_checks: real.github } };
  const outcome = await evaluate({ trusted: realOnly });
  assert.equal(outcome.decision, "refused");
  assert.ok(outcome.reasons.includes("receipt_unverifiable"));
});

test("OSA786-D-1 each real source declares exactly the fields it binds and never fills in the rest", async () => {
  const real = realSources();
  const declared = {
    github: ["repository", "headSha", "environment", "runId"],
    review: ["companyId", "environment", "runId"],
    runner: ["companyId", "environment", "runId"],
  };
  for (const [name, key, id] of REAL_REFS) {
    assert.deepEqual(real[key].binds, declared[key], name);
    assert.ok(real[key].binds.every((field) => BINDING_FIELDS.includes(field)), name);
    const binding = receiptBinding(await real[key].resolve(id));
    for (const field of BINDING_FIELDS) {
      assert.equal(binding[field] !== null, declared[key].includes(field), `${name}.${field}`);
    }
    assert.equal(binding.environment, real[key].environment, name);
  }
  // Flipping bindsBase alone (U-3) is not enough: each source still lacks
  // fields of the scope contract, so it keeps refusing.
  const scope = { companyId, repository, issueIds: ["issue-1"] };
  for (const [name, key, id] of REAL_REFS) {
    const flipped = { ...real[key], bindsBase: true };
    assert.deepEqual(await resolveReceipt({ [name]: flipped }, `${name}:${id}`, scope), { reason: "receipt_unverifiable" }, name);
  }
});

test("OSA786-D-1 a source that does not declare every binding field refuses with receipt_unverifiable", async () => {
  for (const missing of [...BINDING_FIELDS, "environment-declaration", "bindsBase"]) {
    const trusted = sources(baseReceipts());
    const fixture = trusted.receipts.fixture;
    if (missing === "environment-declaration") delete fixture.environment;
    else if (missing === "bindsBase") fixture.bindsBase = false;
    else fixture.binds = fixture.binds.filter((field) => field !== missing);
    const outcome = await evaluate({ trusted });
    assert.equal(outcome.decision, "refused", missing);
    assert.ok(outcome.reasons.includes("receipt_unverifiable"), `${missing}: ${JSON.stringify(outcome.reasons)}`);
  }
});

test("OSA786-D-1 a missing or malformed binding field refuses with receipt_unverifiable", async () => {
  const scope = { companyId, repository, issueIds: ["issue-1"] };
  const cases = {
    companyId: (r) => { r.scope.companyId = null; },
    repository: (r) => { r.tuple.repository = null; },
    prNumber: (r) => { r.tuple.prNumber = "7"; },
    headSha: (r) => { r.tuple.headSha = "b".repeat(12); },
    baseSha: (r) => { r.tuple.baseSha = null; },
    mergeBaseSha: (r) => { delete r.tuple.mergeBaseSha; },
    treeSha: (r) => { r.tuple.treeSha = "F".repeat(40); },
    environment: (r) => { delete r.environment; },
    runId: (r) => { r.runId = ""; },
  };
  assert.deepEqual(Object.keys(cases), BINDING_FIELDS);
  for (const [field, change] of Object.entries(cases)) {
    const receipts = baseReceipts();
    change(receipts.unit);
    const trusted = sources(receipts);
    assert.deepEqual(await resolveReceipt(trusted.receipts, "fixture:unit", scope), { reason: "receipt_unverifiable" }, field);
    await refusedWith(["receipt_unverifiable", "test_class_missing:unit"], { trusted, receipts });
  }
});

test("OSA786-D-1 a mismatched binding refuses with receipt_unverifiable or receipt_tuple_mismatch", async () => {
  const scope = { companyId, repository, issueIds: ["issue-1"] };
  // Outside scope: another environment than the source declares.
  const other = baseReceipts();
  other.unit.environment = "ci";
  assert.deepEqual(await resolveReceipt(sources(other).receipts, "fixture:unit", scope), { reason: "receipt_unverifiable" });
  await refusedWith(["receipt_unverifiable", "test_class_missing:unit"], { receipts: other, trusted: sources(other) });
  // Scope and tuple naming different repositories.
  const split = baseReceipts();
  split.unit.tuple.repository = "osarh-admin/osarh-app";
  assert.deepEqual(await resolveReceipt(sources(split).receipts, "fixture:unit", scope), { reason: "receipt_tuple_mismatch" });
  await refusedWith(["receipt_tuple_mismatch", "test_class_missing:unit"], { receipts: split, trusted: sources(split) });
  // A well-formed tuple for another pull request, merge base or tree.
  for (const [field, value] of [["prNumber", 8], ["mergeBaseSha", B2], ["treeSha", J]]) {
    await refusedWith(["ci_not_clean", "receipt_tuple_mismatch"], { change: (f) => { f.receipts.ci.tuple[field] = value; } });
  }
});

test("sanitizer binds the scan receipt to the sanitized bytes", () => {
  const first = sanitizeEvidence([{ type: "counts", headSha: H, tests: 1, failures: 0, errors: 0, skipped: 0, durationMs: 5 }], vocabulary);
  assert.equal(first.receipt.rulesHash, rulesHashFor(vocabulary));
  assert.notEqual(rulesHashFor(vocabulary), rulesHashFor(evidenceVocabulary({})));
  assert.equal(first.receipt.findings, 0);
  assert.equal(first.receipt.inputSha256.length, 1);
  const rejected = sanitizeEvidence([{ type: "screenshot", png: "..." }, { type: "counts", headSha: H }], vocabulary);
  assert.deepEqual(rejected.artifacts, []);
  assert.deepEqual(rejected.rejected, ["field_not_allowlisted", "field_not_allowlisted"]);
});

test("OSA786-FU-1 identifiers outside the policy vocabulary are refused as free text", async () => {
  const good = baseBundle().artifacts[1];
  for (const artifact of [
    { ...good, assertions: [{ name: "customer.jane.doe", result: "passed" }] },
    { ...good, suiteId: "customer.jane.doe" },
    { ...good, assertions: [{ name: 7, result: "passed" }] },
    { ...good, assertions: [{ name: ["rtl_dir"], result: "passed" }] },
    { ...good, alias: "syn-janedoe" },
    { ...good, class: ["unit"] },
  ]) {
    const result = sanitizeEvidence([artifact], vocabulary);
    assert.deepEqual(result.artifacts, [], JSON.stringify(artifact));
    assert.deepEqual(result.rejected, ["field_not_allowlisted"]);
  }
  // A bundle sealed with a free-text identifier refuses in the evaluator.
  await refusedWith(["evidence_not_sanitized"], {
    change: (f) => {
      const artifacts = [{ ...good, assertions: [{ name: "customer.jane.doe", result: "passed" }] }];
      f.bundle = seal({ ...f.bundle, artifacts, sanitization: { ...f.bundle.sanitization }, bundleHash: undefined });
    },
  });
});

test("OSA786-FU-2 the attested interval must reach the decision and tests must be ordered", async () => {
  // Same tests and unchanged live generation, but the interval ended before
  // the decision.
  const late = { ...sources(baseReceipts()), now: () => "2026-12-13T11:00:01Z" };
  await refusedWith(["staging_interval_unproven"], { trusted: late });
  const early = { ...sources(baseReceipts()), now: () => "2026-12-13T09:59:59Z" };
  await refusedWith(["staging_interval_unproven"], { trusted: early });
  await refusedWith(["staging_interval_unproven"], {
    change: (f) => {
      f.receipts.negative.startedAt = "2026-12-13T10:30:00Z";
      f.receipts.negative.endedAt = "2026-12-13T10:20:00Z";
    },
  });
});

test("OSA786-FU-3 a changed receipt outcome under the same reference is a new input", async () => {
  const ledger = createMemoryLedger();
  const receipts = baseReceipts();
  const first = await evaluate({ ledger, receipts });
  assert.equal(first.decision, "would_grant_dry_run");
  receipts.unit.failedCases = ["placeholder_parity"];
  const second = await evaluate({ ledger, receipts });
  assert.equal(second.decision, "refused");
  assert.deepEqual(second.reasons, ["test_failed:unit"]);
  assert.notEqual(second.inputsHash, first.inputsHash);
  const revoked = baseReceipts();
  const ledger2 = createMemoryLedger();
  await evaluate({ ledger: ledger2, receipts: revoked });
  revoked.sec.decision.outcome = "revoked";
  assert.deepEqual((await evaluate({ ledger: ledger2, receipts: revoked })).reasons, ["review_revoked"]);
  // A staging attestation that changes under the same reference is also new.
  const ledger3 = createMemoryLedger();
  const trusted = sources(baseReceipts());
  await evaluate({ ledger: ledger3, trusted });
  const original = trusted.staging.resolve;
  trusted.staging.resolve = async (ref) => ({ ...(await original(ref)), intervalStart: "2026-12-13T10:05:00Z" });
  const changed = await evaluate({ ledger: ledger3, trusted });
  assert.equal(changed.decision, "would_grant_dry_run");
  // Entries: pending, would-grant, pending, would-grant. Since OSA-790 the
  // returned entry is the stored one, so it carries the outcome's number.
  assert.equal(changed.ledgerEntry.attempt, 4);
});

test("OSA786-FU-3b a changed unresolved-thread state after a stored would-grant returns the current refusal", async () => {
  // The Tech Lead's reproduction on OSA-786 (comment cc3608b0).
  const ledger = createMemoryLedger();
  const first = await evaluate({ ledger });
  assert.equal(first.decision, "would_grant_dry_run");
  const unresolved = (f) => { f.pr.hasUnresolvedThreads = true; };
  const second = await evaluate({ ledger, change: unresolved });
  const withoutLedger = await evaluate({ change: unresolved });
  assert.equal(second.decision, "refused");
  assert.deepEqual(second.reasons, ["ci_not_clean"]);
  assert.deepEqual([second.decision, second.reasons], [withoutLedger.decision, withoutLedger.reasons]);
  assert.notEqual(second.inputsHash, first.inputsHash);
  assert.equal(second.ledgerWrite, "appended");
  assert.equal(second.ledgerEntry.status, "refused");
  const pr = basePr();
  unresolved({ pr });
  assert.deepEqual((await verifyStagingDecisionAtUse(policy, first, pr, baseBundle(), sources(baseReceipts()))).reasons,
    ["stale_at_use"]);
  const { entries } = await ledger.read(first.gateIdentity);
  assert.deepEqual(entries.map((entry) => entry.status), ["pending", "would_grant_dry_run", "pending", "refused"]);
});

test("OSA786-FU-3b any refusal-relevant change after a stored would-grant returns the current refusal", async () => {
  const early = () => ({ ...sources(baseReceipts()), now: () => "2026-12-13T09:59:59Z" });
  const cases = [
    ["threads unavailable", { change: (f) => { delete f.pr.hasUnresolvedThreads; } }],
    ["github check failed", { change: (f) => { f.pr.githubChecks[0].conclusion = "failure"; } }],
    ["required check missing", { change: (f) => { f.pr.requiredGithubChecks.push({ name: "lint", appPinned: false }); } }],
    ["required check app-pinned", { change: (f) => { f.pr.requiredGithubChecks[0].appPinned = true; } }],
    ["ci receipt failed", { change: (f) => { f.receipts.ci.conclusion = "failure"; } }],
    ["unit case failed", { change: (f) => { f.receipts.unit.failedCases = ["placeholder_parity"]; } }],
    ["review revoked", { change: (f) => { f.receipts.sec.decision.outcome = "revoked"; } }],
    ["decision time outside the interval", { trusted: early }],
  ];
  for (const [label, { change, trusted }] of cases) {
    const ledger = createMemoryLedger();
    const receipts = baseReceipts();
    const first = await evaluate({ ledger, receipts });
    assert.equal(first.decision, "would_grant_dry_run", label);
    const options = (withLedger) => {
      const fixture = { pr: basePr(), bundle: baseBundle(), receipts };
      if (change) change(fixture);
      return { pr: fixture.pr, bundle: fixture.bundle, receipts: fixture.receipts, trusted: trusted?.(), ledger: withLedger };
    };
    const current = await evaluate(options(ledger));
    const expected = await evaluate(options(undefined));
    assert.equal(current.decision, "refused", label);
    assert.deepEqual(current.reasons, expected.reasons, label);
    assert.ok(current.reasons.length > 0, label);
    assert.equal(current.ledgerWrite, "appended", label);
    assert.equal(current.ledgerEntry.status, "refused", label);
    // Repeating the refused input is a duplicate of the refusal, not the grant.
    const repeated = await evaluate(options(ledger));
    assert.equal(repeated.decision, "refused", label);
    assert.equal(repeated.ledgerWrite, "duplicate_input", label);
    // Entries: pending, would-grant, pending, refused. It matches the refusal.
    assert.equal(repeated.duplicateOfAttempt, 4, label);
  }
});

test("OSA786-FU-3b the ledger dedups on the outcome-bound key and requires one", async () => {
  const ledger = createMemoryLedger();
  const identity = gateIdentity({ companyId, repository, prNumber: 7, baseRef: "production", headSha: H, baseSha: B1, gate: "g" });
  const attempt = (status, reasons) => recordAttempt(ledger, identity,
    { inputsHash: "in-1", dedupKey: attemptKey("in-1", status, reasons), policyVersion: "v1" },
    async () => ({ status, reasons }));
  assert.equal((await attempt("would_grant_dry_run", [])).write, "appended");
  // Same inputsHash, different outcome: appended, never deduplicated.
  const refused = await attempt("refused", ["ci_not_clean"]);
  assert.equal(refused.write, "appended");
  assert.equal(refused.entry.status, "refused");
  assert.equal((await attempt("refused", ["ci_not_clean"])).write, "duplicate");
  assert.equal(attemptKey("in-1", "refused", ["b", "a"]), attemptKey("in-1", "refused", ["a", "b"]));
  await assert.rejects(recordAttempt(ledger, identity, { inputsHash: "in-1" }, async () => ({ status: "refused", reasons: [] })),
    /dedup key/);
  const { entries } = await ledger.read(identity);
  assert.deepEqual(entries.map((entry) => entry.status), ["pending", "would_grant_dry_run", "pending", "refused"]);
});

test("OSA786-FU-3b an outcome change after a target edit is appended, not deduplicated", async () => {
  // Since OSA787-FU-INPUT-COVERAGE a target edit without a policyVersion bump
  // also changes inputsHash; the outcome-bound key still separates attempts.
  const ledger = createMemoryLedger();
  const first = await evaluate({ ledger });
  assert.equal(first.decision, "would_grant_dry_run");
  const stricter = { ...policy, targets: policy.targets.map((target) => ({ ...target, requiredChecks: [...target.requiredChecks, "lint"] })) };
  const current = await evaluateStagingApproval(stricter, basePr(), baseBundle(), sources(baseReceipts()), ledger);
  assert.notEqual(current.inputsHash, first.inputsHash);
  assert.equal(current.decision, "refused");
  assert.deepEqual(current.reasons, ["ci_not_clean"]);
  assert.equal(current.ledgerWrite, "appended");
});

test("OSA787-FU-LEDGER-INTEGRITY a tampered stored entry refuses with ledger_integrity_mismatch", async () => {
  // Before OSA-790 a stored outcome whose content no longer matched its key
  // silently suppressed the append. Every read now recomputes every key.
  const tampers = [
    ["outcome status and reasons", (entries) => { entries[1] = { ...entries[1], status: "refused", reasons: ["tampered"] }; }],
    ["outcome inputsHash", (entries) => { entries[1] = { ...entries[1], inputsHash: "0".repeat(64) }; }],
    ["outcome reasons", (entries) => { entries[1] = { ...entries[1], reasons: ["ci_not_clean"] }; }],
    ["outcome key", (entries) => { entries[1] = { ...entries[1], dedupKey: attemptKey("other", "would_grant_dry_run", []) }; }],
    ["outcome key removed", (entries) => { delete entries[1].dedupKey; }],
    ["outcome reasons not a list", (entries) => { entries[1] = { ...entries[1], reasons: "ci_not_clean" }; }],
    ["pending marker carrying a key", (entries) => { entries[0] = { ...entries[0], dedupKey: entries[1].dedupKey }; }],
    ["unknown status", (entries) => { entries[1] = { ...entries[1], status: "granted " }; }],
    ["empty entry", (entries) => { entries.push(null); }],
  ];
  for (const [label, tamper] of tampers) {
    const ledger = createMemoryLedger();
    const first = await evaluate({ ledger });
    assert.equal(first.ledgerWrite, "appended", label);
    const { revision, entries } = await ledger.read(first.gateIdentity);
    tamper(entries);
    assert.equal((await ledger.compareAndSet(first.gateIdentity, revision, entries)).ok, true, label);
    const stored = await ledger.read(first.gateIdentity);
    const current = await evaluate({ ledger });
    assert.equal(current.decision, "refused", label);
    assert.deepEqual(current.reasons, [LEDGER_INTEGRITY_MISMATCH], label);
    assert.equal(current.ledgerWrite, "none", label);
    assert.equal(current.ledgerEntry, undefined, label);
    // Nothing was appended, and the same input without a ledger still grants.
    assert.deepEqual(await ledger.read(first.gateIdentity), stored, label);
    assert.equal((await evaluate()).decision, "would_grant_dry_run", label);
    await assert.rejects(readLedger(ledger, first.gateIdentity), LedgerIntegrityError, label);
    await assert.rejects(invalidate(ledger, first.gateIdentity, "head_moved", "2026-12-13T12:00:00Z"),
      (error) => error instanceof LedgerIntegrityError && error.code === LEDGER_INTEGRITY_MISMATCH, label);
  }
  // A refusal that has other reasons keeps them next to the integrity code.
  const ledger = createMemoryLedger();
  const first = await evaluate({ ledger });
  const { revision, entries } = await ledger.read(first.gateIdentity);
  entries[1] = { ...entries[1], reasons: ["tampered"] };
  await ledger.compareAndSet(first.gateIdentity, revision, entries);
  const refused = await evaluate({ ledger, change: (f) => { f.pr.hasUnresolvedThreads = true; } });
  assert.deepEqual(refused.reasons, ["ci_not_clean", LEDGER_INTEGRITY_MISMATCH]);
});

test("OSA787-FU-LEDGER-INTEGRITY an intact ledger reads, and every entry it writes recomputes", async () => {
  const ledger = createMemoryLedger();
  const identity = gateIdentity({ companyId, repository, prNumber: 7, baseRef: "production", headSha: H, baseSha: B1, gate: "g" });
  const grant = (inputsHash) => recordAttempt(ledger, identity,
    { inputsHash, dedupKey: attemptKey(inputsHash, "granted", []) }, async () => ({ status: "granted", reasons: [] }));
  await grant("in-1");
  await grant("in-2");
  await invalidate(ledger, identity, "head_moved", "2026-12-13T12:00:00Z");
  await grant("in-3");
  const { entries } = await readLedger(ledger, identity);
  assert.deepEqual(entries.map((entry) => entry.status),
    ["pending", "granted", "pending", "refused", "invalidated", "pending", "refused"]);
  for (const entry of entries) {
    if (entry.status === "pending" || entry.status === "invalidated") assert.equal(entry.dedupKey, undefined);
    else assert.equal(entry.dedupKey, attemptKey(entry.inputsHash, entry.status, entry.reasons));
  }
});

test("OSA787-FU-LEDGER-API recordAttempt returns appended, duplicate or lost_grant_race", async () => {
  const identity = gateIdentity({ companyId, repository, prNumber: 7, baseRef: "production", headSha: H, baseSha: B1, gate: "g" });
  const attempt = (ledger, inputsHash, status, reasons = [], gate) => recordAttempt(ledger, identity,
    { inputsHash, dedupKey: attemptKey(inputsHash, status, reasons) },
    async () => { await gate?.(); return { status, reasons }; });

  // appended: the entry this call wrote, with its attempt number.
  const ledger = createMemoryLedger();
  const appended = await attempt(ledger, "in-1", "refused", ["ci_not_clean"]);
  assert.deepEqual(Object.keys(appended).sort(), ["attempt", "entry", "write"]);
  assert.equal(appended.write, "appended");
  assert.equal(appended.attempt, 2);
  assert.deepEqual(appended.entry, (await ledger.read(identity)).entries[1]);

  // duplicate: only the attempt number of the matching outcome, no entry.
  const duplicate = await attempt(ledger, "in-1", "refused", ["ci_not_clean"]);
  assert.deepEqual(duplicate, { write: "duplicate", attempt: 2 });

  // A grant on a granted identity is appended as a refusal, never returned as
  // a duplicate of the stored grant, even with the same inputs.
  const granted = await attempt(ledger, "in-2", "granted");
  assert.equal(granted.write, "appended");
  assert.equal(granted.entry.status, "granted");
  const again = await attempt(ledger, "in-2", "granted");
  assert.equal(again.write, "appended");
  assert.equal(again.entry.status, "refused");
  assert.deepEqual(again.entry.reasons, ["already_granted"]);
  assert.equal(again.winner, undefined);

  // lost_grant_race: the grant was stored by another writer after this call
  // claimed its attempt. The winner is the only stored entry ever returned.
  const raced = createMemoryLedger();
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  const loser = attempt(raced, "in-3", "granted", [], () => held);
  await new Promise((resolve) => setImmediate(resolve));
  const winner = await attempt(raced, "in-4", "granted");
  release();
  const lost = await loser;
  assert.deepEqual(Object.keys(lost).sort(), ["attempt", "winner", "write"]);
  assert.equal(lost.write, "lost_grant_race");
  assert.deepEqual(lost.winner, winner.entry);
  assert.equal(lost.attempt, winner.attempt);
  // The returned winner is a copy; changing it does not change the store.
  lost.winner.status = "refused";
  const { entries } = await readLedger(raced, identity);
  assert.deepEqual(entries.map((entry) => entry.status), ["pending", "pending", "granted"]);

  // No result carries the old `duplicate` flag.
  for (const result of [appended, duplicate, granted, again, winner, lost]) assert.equal(result.duplicate, undefined);
});

test("OSA787-FU-INPUT-COVERAGE a changed policy body under the same version label is a new attempt, never a duplicate", async () => {
  const ledger = createMemoryLedger();
  const first = await evaluate({ ledger });
  assert.equal(first.decision, "would_grant_dry_run");
  const edits = [
    ["issue ids", (p) => ({ ...p, targets: p.targets.map((target) => ({ ...target, issueIds: [...target.issueIds, "issue-2"] })) })],
    ["reviewer ids", (p) => ({ ...p, targets: p.targets.map((target) => ({ ...target,
      reviewStages: target.reviewStages.map((stage) => ({ ...stage, reviewerIds: [...stage.reviewerIds, "another"] })) })) })],
    ["suite revision", (p) => ({ ...p, suites: { ...p.suites, negative: { ...p.suites.negative, suiteRevision: "r2" } } })],
  ];
  let attempt = 2;
  for (const [label, edit] of edits) {
    const edited = validateStagingPolicy(edit(policy));
    assert.equal(edited.policyVersion, policy.policyVersion, label);
    const current = await evaluateStagingApproval(edited, basePr(), baseBundle(), sources(baseReceipts()), ledger);
    assert.notEqual(current.policyHash, first.policyHash, label);
    assert.notEqual(current.inputsHash, first.inputsHash, label);
    if (current.decision === "would_grant_dry_run") {
      assert.equal(current.ledgerWrite, "appended", label);
      attempt += 2;
      assert.equal(current.ledgerEntry.attempt, attempt, label);
      assert.equal(current.ledgerEntry.policyHash, current.policyHash, label);
    } else {
      // An edit may also change the outcome; it is still never a duplicate.
      assert.notEqual(current.ledgerWrite, "duplicate_input", label);
      attempt += 2;
    }
    // A decision recorded under the old body is stale under the new one.
    assert.deepEqual((await verifyStagingDecisionAtUse(edited, first, basePr(), baseBundle(), sources(baseReceipts()))).reasons,
      ["stale_at_use"], label);
  }
  // Editing another target's policy is not an input of this one.
  const other = validateStagingPolicy({ ...policy, targets: [...policy.targets, { ...policy.targets[0], baseRef: "main" }] });
  const unrelated = await evaluateStagingApproval(other, basePr(), baseBundle(), sources(baseReceipts()), ledger);
  assert.equal(unrelated.policyHash, first.policyHash);
  assert.equal(unrelated.inputsHash, first.inputsHash);
  assert.equal(unrelated.ledgerWrite, "duplicate_input");
});

test("OSA786-D-2 an unbound review does not count and refuses with review_missing:<stage>", async () => {
  for (const [name, change] of [
    ["no decision", (r) => { delete r.decision; }],
    ["no decision id", (r) => { r.decision.id = ""; }],
    ["no native stage", (r) => { delete r.decision.stageId; }],
    ["no run", (r) => { delete r.run; }],
    ["decision from another run", (r) => { r.decision.runId = "run-other"; }],
    ["receipt run is not the reviewer run", (r) => { r.runId = "run-other"; }],
    ["run of another agent", (r) => { r.run.agentId = "someone-else"; }],
    ["no candidate SHA", (r) => { r.decision.candidateSha = null; }],
    ["abbreviated candidate SHA", (r) => { r.decision.candidateSha = H.slice(0, 12); }],
  ]) {
    const outcome = await evaluate({ change: (f) => change(f.receipts.sec) });
    assert.deepEqual([outcome.decision, outcome.reasons], ["refused", ["review_missing:independent"]], name);
  }
  // Outcome, reviewer and provider claimed outside the bound records are ignored.
  await refusedWith(["review_missing:independent"], {
    change: (f) => {
      Object.assign(f.receipts.sec, { outcome: "accepted", actorId: "security-reviewer", provider: "openai" });
      f.receipts.sec.decision.outcome = "changes_requested";
    },
  });
});

test("OSA786-D-2 a decision bound to another candidate SHA refuses with review_stale_sha", async () => {
  await refusedWith(["review_stale_sha"], { change: (f) => { f.receipts.sec.decision.candidateSha = J; } });
});

test("OSA786-D-2 an invalidated or revoked stage decision refuses with review_revoked", async () => {
  for (const outcome of ["invalidated", "revoked"]) {
    await refusedWith(["review_revoked"], { change: (f) => { f.receipts.acp.decision.outcome = outcome; } });
  }
});

test("OSA786-D-2 independence uses the provider from the reviewer's run", async () => {
  const [independent, acp] = policy.targets[0].reviewStages;
  const { provider: _provider, ...unpinned } = independent;
  const open = validateStagingPolicy({ ...policy, targets: [{ ...policy.targets[0], reviewStages: [unpinned, acp] }] });
  for (const [name, provider] of [["same provider as the author", "anthropic"], ["no provider on the run", null]]) {
    const receipts = baseReceipts();
    // The receipt claims openai at the top level; only the run counts.
    receipts.sec.provider = "openai";
    receipts.sec.run.provider = provider;
    const outcome = await evaluateStagingApproval(open, basePr(), baseBundle(), sources(receipts));
    assert.deepEqual([outcome.decision, outcome.reasons], ["refused", ["review_provider_not_independent"]], name);
  }
  // With the stage pinned to openai, a run on another provider is not that stage's review.
  await refusedWith(["review_missing:independent"], { change: (f) => { f.receipts.sec.run.provider = "anthropic"; } });
});

test("OSA786-D-2 the Paperclip source resolves only a native decision and its own run", async () => {
  const resolved = await realSources().review.resolve("issue-1:decision-1");
  assert.deepEqual(resolved.decision, {
    id: "decision-1", stageId: "stage-1", outcome: "accepted", actorId: "security-reviewer", runId: "run-1", candidateSha: null,
  });
  assert.deepEqual(resolved.run, { id: "run-1", agentId: "security-reviewer", provider: "openai" });
  assert.equal(resolved.runId, "run-1");
  // A stage that is no longer completed invalidates its approval.
  const reset = await realSources({ issue: { executionState: { completedStageIds: [] } } }).review.resolve("issue-1:decision-1");
  assert.equal(reset.decision.outcome, "invalidated");
  for (const [name, options, id] of [
    ["the old stage:run reference", {}, "issue-1:stage-1:run-1"],
    ["a decision of another company", { decision: { companyId: "company-2" } }, "issue-1:decision-1"],
    ["a decision of another issue", { decision: { issueId: "issue-9" } }, "issue-1:decision-1"],
    ["a decision without a run", { decision: { createdByRunId: null } }, "issue-1:decision-1"],
    ["a decision whose run is not on the issue", { runs: [{ runId: "run-2", agentId: "security-reviewer" }] }, "issue-1:decision-1"],
    ["a decision for a stage not in the policy", { decision: { stageId: "stage-9" } }, "issue-1:decision-1"],
  ]) {
    assert.equal(await realSources(options).review.resolve(id), null, name);
  }
  const noReader = paperclipReviewSource({ companyId, getJson: async () => null });
  assert.equal(await noReader.resolve("issue-1:decision-1"), null);
  // Even through a source that declared the full contract, the decision
  // binds no candidate SHA, so the review refuses.
  const full = { ...realSources().review, bindsBase: true, binds: [...BINDING_FIELDS] };
  assert.deepEqual(
    await resolveReceipt({ paperclip_review: full }, "paperclip_review:issue-1:decision-1", { companyId, repository, issueIds: ["issue-1"] }),
    { reason: "receipt_unverifiable" },
  );
});
