import { PROVIDERS, SHA, githubCheckBlockers, isPath, isText } from "./policy.mjs";
import { classifyStagingChange } from "./staging-classify.mjs";
import { LedgerIntegrityError, attemptKey, gateIdentity, recordAttempt } from "./staging-ledger.mjs";
import { canonicalJson, evidenceVocabulary, rulesHashFor, sha256, verifySanitization } from "./staging-sanitize.mjs";
import { resolveReceipt } from "./staging-sources.mjs";

// Evidence-bound staging approval evaluator (OSA-778, design OSA-783 synthesis).
// Modes: `disabled` (default) and `dry_run`. The only non-refusal outcomes are
// `would_grant_dry_run` and `not_applicable_no_runtime_change`. There is no
// `internal_record` mode, no GitHub write path and no merge path. The output is
// a scoped observation receipt and grants nothing by itself.
export const GATE = "internal_low_risk_staging";
export const BUNDLE_SCHEMA = "osarh.staging-evidence.v1";
const MODES = ["disabled", "dry_run"];
const REPOSITORY = /^[a-z\d][a-z\d-]*\/[a-z\d_.-]+$/i;
const STAGING_CLASSES = ["http_browser", "negative"];
const REQUIRED_CLASSES = { i18n_literal: ["unit", "http_browser", "negative"] };
const ISOLATION_COVERAGE = ["outbound", "async", "data", "storage", "cache", "queue", "cleanup"];
const STAGING_COMPONENTS = ["app", "assets", "workers"];
const REVOKED = new Set(["revoked", "dismissed", "invalidated"]);
const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

function isList(values, predicate) {
  return Array.isArray(values) && values.length > 0 && values.every(predicate) && new Set(values).size === values.length;
}

function isSuite(suite) {
  return suite && isText(suite.suiteId) && isText(suite.suiteRevision) && isList(suite.requiredCases, isText);
}

export function validateStagingPolicy(policy) {
  if (policy?.mode === "internal_record") {
    throw new Error("internal_record is not implemented. Enabling it is a separate CTO decision (U-6).");
  }
  const mode = policy?.mode ?? "disabled";
  if (!MODES.includes(mode) || !isText(policy?.policyVersion) || !isText(policy?.companyId)
      || !/^[a-z\d.-]+$/i.test(policy?.stagingHost ?? "") || !Array.isArray(policy?.targets)
      || !REQUIRED_CLASSES.i18n_literal.every((testClass) => isSuite(policy.suites?.[testClass]))) {
    throw new Error("Expected a staging policy with mode, policyVersion, companyId, stagingHost, suites and targets.");
  }
  const scopes = new Set();
  for (const target of policy.targets) {
    const stages = target?.reviewStages;
    if (!target || !REPOSITORY.test(target.repository ?? "") || !isPath(target.baseRef)
        || !isList(target.requiredChecks, isText) || !isList(target.issueIds, isText)
        || !isList(stages?.map((stage) => stage?.stage), isText)
        || !stages.every((stage) => isList(stage.reviewerIds, isText) && typeof stage.independent === "boolean"
          && (stage.provider === undefined || PROVIDERS.has(stage.provider)))
        || !stages.some((stage) => stage.independent)) {
      throw new Error("Each staging target needs a repository, base ref, issue ids, required checks and review stages with at least one independent stage.");
    }
    const scope = `${target.repository.toLowerCase()}:${target.baseRef}`;
    if (scopes.has(scope)) throw new Error("A repository and base ref may have only one staging policy.");
    scopes.add(scope);
  }
  return { ...policy, mode };
}

export function bundleHash(bundle) {
  const { bundleHash: _ignored, ...rest } = bundle;
  return sha256(canonicalJson(rest));
}

function sameTuple(left, right) {
  return ["repository", "prNumber", "headSha", "baseSha", "mergeBaseSha", "treeSha"]
    .every((key) => left?.[key] === right?.[key]);
}

function within(time, start, end) {
  return TIME.test(time ?? "") && Date.parse(start) <= Date.parse(time) && Date.parse(time) <= Date.parse(end);
}

async function checkStaging(policy, candidate, bundle, trustedSources, observedAt) {
  const reasons = [];
  const staging = bundle.staging ?? {};
  if (staging.branchTipSha !== candidate.headSha || staging.deployRun?.headSha !== candidate.headSha) {
    // An unrelated or older deployment is never candidate proof.
    return { reasons: ["staging_sha_mismatch"], attestation: null };
  }
  // The deploy run and branch tip only corroborate. The served identity over
  // the whole test interval must come from the H-2 contract, an input here.
  const contract = trustedSources?.staging;
  if (!contract || typeof contract.resolve !== "function" || typeof contract.currentGeneration !== "function"
      || !isText(staging.attestationRef)) {
    return { reasons: ["staging_interval_unproven"], attestation: null };
  }
  let attestation;
  try {
    attestation = await contract.resolve(staging.attestationRef);
  } catch {
    attestation = null;
  }
  if (!attestation || attestation.ref !== staging.attestationRef || attestation.host !== policy.stagingHost
      || !STAGING_COMPONENTS.every((component) => attestation.components?.[component] === candidate.headSha)
      || !Number.isSafeInteger(attestation.generationBefore)
      || attestation.generationBefore !== attestation.generationAfter
      || !TIME.test(attestation.intervalStart ?? "") || !TIME.test(attestation.intervalEnd ?? "")
      // The contract covers [first test start, decision]: an interval that
      // ended before this decision does not prove what is served now.
      || !within(observedAt, attestation.intervalStart, attestation.intervalEnd)) {
    reasons.push("staging_interval_unproven");
    return { reasons, attestation: null };
  }
  // The interval runs to the decision, so the generation is read again now.
  let generation;
  try {
    generation = await contract.currentGeneration();
  } catch {
    generation = undefined;
  }
  if (generation !== attestation.generationAfter) return { reasons: ["staging_interval_unproven"], attestation: null };
  return { reasons, attestation, generation };
}

async function checkIsolation(trustedSources, bundle, attestation) {
  const attester = trustedSources?.isolation;
  if (!attester || typeof attester.resolve !== "function" || !isText(bundle.isolation?.attestationRef)) {
    return { reasons: ["isolation_unproven"], record: null };
  }
  let record;
  try {
    record = await attester.resolve(bundle.isolation.attestationRef);
  } catch {
    record = null;
  }
  return record && record.ref === bundle.isolation.attestationRef
    && ISOLATION_COVERAGE.every((area) => record.coverage?.includes(area))
    && (!attestation || record.generation === attestation.generationBefore)
    ? { reasons: [], record }
    : { reasons: ["isolation_unproven"], record: null };
}

async function resolveAll(trustedSources, refs, scope, kind, reasons) {
  const receipts = [];
  for (const ref of refs) {
    const { receipt, reason } = await resolveReceipt(trustedSources?.receipts, ref, scope);
    if (reason) reasons.add(reason);
    else if (receipt.kind !== kind) reasons.add("receipt_unverifiable");
    else receipts.push(receipt);
  }
  return receipts;
}

// OSA786-D-2: a review is bound only when the receipt carries the native stage
// decision, the run that created it and the candidate SHA the decision
// accepted. The decision and run must agree on the run and the reviewer, and
// the receipt's own run is that run. Outcome and reviewer come from the
// decision and the provider from the run; nothing else in the receipt counts.
function reviewBound(review) {
  const { decision, run } = review;
  return isText(decision?.id) && isText(decision.stageId) && isText(decision.actorId) && isText(run?.id)
    && decision.runId === run.id && review.runId === run.id && decision.actorId === run.agentId;
}

function checkReviews(target, candidate, contributors, reviews, reasons) {
  const authors = new Set(contributors.map((actor) => actor.actorId));
  for (const stage of target.reviewStages) {
    const matching = reviews.filter((review) => review.stage === stage.stage);
    if (matching.length === 0) {
      reasons.add(`review_missing:${stage.stage}`);
      continue;
    }
    for (const review of matching) {
      const outcome = review.decision?.outcome;
      const actorId = review.decision?.actorId;
      const provider = review.run?.provider;
      // An unbound review, or one not bound to a full candidate SHA, does not count.
      if (!reviewBound(review) || !SHA.test(review.decision.candidateSha ?? "")) reasons.add(`review_missing:${stage.stage}`);
      else if (review.decision.candidateSha !== candidate.headSha || review.tuple?.headSha !== candidate.headSha) {
        reasons.add("review_stale_sha");
      } else if (!sameTuple(review.tuple, candidate)) reasons.add("receipt_tuple_mismatch");
      else if (REVOKED.has(outcome)) reasons.add("review_revoked");
      else if (outcome !== "accepted" || !stage.reviewerIds.includes(actorId)
          || (stage.provider && provider !== stage.provider)) reasons.add(`review_missing:${stage.stage}`);
      else if (contributors.length === 0 || authors.has(actorId) || !PROVIDERS.has(provider)
          || (stage.independent && contributors.some((actor) => actor.provider === provider))) {
        reasons.add("review_provider_not_independent");
      }
    }
  }
}

function checkTests(policy, categories, tests, attestation, reasons) {
  const classes = [...new Set(categories.flatMap((category) => REQUIRED_CLASSES[category] ?? []))];
  for (const testClass of classes) {
    const suite = policy.suites[testClass];
    // A mislabelled suite does not count for the class.
    const matching = tests.filter((test) => test.class === testClass && test.suiteId === suite.suiteId
      && test.suiteRevision === suite.suiteRevision);
    const covered = matching.filter((test) => Number.isSafeInteger(test.tests) && test.tests > 0
      && suite.requiredCases.every((name) => test.executedCases?.includes(name) && !test.skippedCases?.includes(name))
      && (!STAGING_CLASSES.includes(testClass) || hostOf(test.targetUrl) === policy.stagingHost));
    if (covered.length === 0) {
      reasons.add(`test_class_missing:${testClass}`);
      continue;
    }
    if (matching.some((test) => !Array.isArray(test.failedCases) || test.failedCases.length > 0)) {
      reasons.add(`test_failed:${testClass}`);
    }
    if (STAGING_CLASSES.includes(testClass)) {
      for (const test of covered) {
        // Without an attestation the staging check has already refused.
        if (attestation && (!within(test.startedAt, attestation.intervalStart, attestation.intervalEnd)
            || !within(test.endedAt, attestation.intervalStart, attestation.intervalEnd)
            || Date.parse(test.startedAt) > Date.parse(test.endedAt))) {
          reasons.add("staging_interval_unproven");
        }
      }
    }
  }
  return classes;
}

function hostOf(url) {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && !parsed.search && !parsed.username ? parsed.hostname : null;
  } catch {
    return null;
  }
}

// evaluateStagingApproval(policy, prSnapshot, bundle, trustedSources, ledger)
// - prSnapshot: the trusted read-only GitHub snapshot (github.mjs plus
//   mergeBaseSha, treeSha and lang file texts).
// - bundle: references only. Receipt bodies are resolved through
//   trustedSources.receipts and never read from the bundle.
// - trustedSources: { receipts, staging?, isolation?, now? }. `staging` is the
//   H-2 interval/generation contract and `isolation` the H-3 pre-flight
//   attestation. Without them the result refuses.
// - ledger: optional store (see staging-ledger.mjs) for one record per
//   identity and no repeated append for an unchanged input and outcome. The
//   result is always the decision evaluated now, never a stored outcome.
export async function evaluateStagingApproval(policy, pr, bundle, trustedSources, ledger) {
  const observedAt = trustedSources?.now?.() ?? new Date().toISOString();
  const result = (decision, reasons, details = {}) => ({
    gate: GATE,
    mode: policy.mode,
    repository: pr?.repository,
    number: pr?.number,
    headSha: pr?.headSha,
    baseSha: pr?.baseSha,
    decision,
    reasons,
    observedAt,
    ...details,
  });
  if (policy.mode !== "dry_run") return result("disabled", ["policy_disabled"]);
  const target = policy.targets.find((entry) => entry.repository.toLowerCase() === pr?.repository
    && entry.baseRef === pr?.baseRef);
  if (!target) return result("out_of_scope", ["repository_or_branch_not_configured"]);

  const classification = classifyStagingChange(pr);
  if (classification.refusals.length) return result("refused", classification.refusals, { classification });
  if (classification.categories.every((category) => category === "docs")) {
    // Docs never reach the staging gate. They continue under the existing
    // low-risk merge rule; this is not a grant.
    return result("not_applicable_no_runtime_change", [], { classification });
  }

  const tuple = {
    repository: pr.repository, prNumber: pr.number, headSha: pr.headSha,
    baseSha: pr.baseSha, mergeBaseSha: pr.mergeBaseSha, treeSha: pr.treeSha,
  };
  if (!["headSha", "baseSha", "mergeBaseSha", "treeSha"].every((key) => SHA.test(tuple[key] ?? ""))) {
    return result("refused", ["candidate_identity_unavailable"], { classification });
  }
  const candidate = bundle?.schema === BUNDLE_SCHEMA ? bundle.candidate : null;
  if (!candidate || candidate.repository !== tuple.repository || candidate.prNumber !== tuple.prNumber) {
    return result("refused", ["receipt_tuple_mismatch"], { classification });
  }
  if (candidate.headSha !== tuple.headSha || candidate.treeSha !== tuple.treeSha) {
    return result("refused", ["stale_head"], { classification });
  }
  if (candidate.baseRef !== pr.baseRef || candidate.baseSha !== tuple.baseSha || candidate.mergeBaseSha !== tuple.mergeBaseSha) {
    return result("refused", ["base_mismatch"], { classification });
  }

  const reasons = new Set();
  const computedBundleHash = (() => {
    try {
      return bundleHash(bundle);
    } catch {
      return null;
    }
  })();
  if (!computedBundleHash || bundle.bundleHash !== computedBundleHash) reasons.add("bundle_hash_mismatch");

  // H-3 is a pre-flight gate, H-2 the served identity over the interval.
  const staging = await checkStaging(policy, tuple, bundle, trustedSources, observedAt);
  staging.reasons.forEach((reason) => reasons.add(reason));
  const isolation = await checkIsolation(trustedSources, bundle, staging.attestation);
  isolation.reasons.forEach((reason) => reasons.add(reason));

  const scope = { companyId: policy.companyId, repository: tuple.repository, issueIds: target.issueIds };
  const asRefs = (values) => (Array.isArray(values) ? values : []);
  const [implementation, ci, reviews, tests] = [
    await resolveAll(trustedSources, asRefs(bundle.implementation ? [bundle.implementation] : []), scope, "implementation", reasons),
    await resolveAll(trustedSources, asRefs(bundle.ci), scope, "ci", reasons),
    await resolveAll(trustedSources, asRefs(bundle.reviews), scope, "review", reasons),
    await resolveAll(trustedSources, asRefs(bundle.tests), scope, "test", reasons),
  ];
  for (const receipt of [...implementation, ...ci, ...tests]) {
    if (!sameTuple(receipt.tuple, tuple)) reasons.add("receipt_tuple_mismatch");
  }
  const bound = (receipts) => receipts.filter((receipt) => sameTuple(receipt.tuple, tuple));

  const ciReceipts = bound(ci);
  if (githubCheckBlockers(pr).length || pr.hasUnresolvedThreads !== false
      || target.requiredChecks.some((name) => {
        const named = ciReceipts.filter((receipt) => receipt.name === name);
        return named.length === 0 || named.some((receipt) => receipt.conclusion !== "success");
      })
      || ciReceipts.some((receipt) => receipt.conclusion !== "success")) {
    reasons.add("ci_not_clean");
  }

  const contributors = bound(implementation).length === 1
    && isList(bound(implementation)[0].contributors, (actor) => isText(actor?.actorId) && PROVIDERS.has(actor?.provider))
    ? bound(implementation)[0].contributors
    : [];
  checkReviews(target, tuple, contributors, reviews, reasons);

  const coverage = checkTests(policy, classification.categories, bound(tests), staging.attestation, reasons);

  const vocabulary = evidenceVocabulary(policy.suites);
  if (!verifySanitization(bundle.artifacts, bundle.sanitization, vocabulary)) reasons.add("evidence_not_sanitized");
  else if (bundle.artifacts.some((artifact) => artifact.headSha !== tuple.headSha)) reasons.add("receipt_tuple_mismatch");

  // The observation that a consumer must re-check at use (C-4). It holds the
  // full resolved receipts and attestations, not only their references, so a
  // source that later reports a different outcome under the same reference is
  // a new input and never matches a stored outcome. It also holds the
  // classification and every GitHub field the CI rule reads, and the hash of
  // the effective policy content, so an edited policy body under an unchanged
  // policyVersion label is a new input (OSA787-FU-INPUT-COVERAGE).
  const policyHash = effectivePolicyHash(policy, target);
  const observation = {
    tuple,
    classification,
    policyVersion: policy.policyVersion,
    policyHash,
    rulesHash: rulesHashFor(vocabulary),
    bundleHash: computedBundleHash,
    receipts: [...implementation, ...ci, ...reviews, ...tests],
    staging: staging.attestation ? { attestation: staging.attestation, generation: staging.generation } : null,
    isolation: isolation.record,
    github: {
      checks: pr.githubChecks ?? null,
      required: pr.requiredGithubChecks ?? null,
      hasUnresolvedThreads: pr.hasUnresolvedThreads ?? null,
    },
  };
  let inputsHash;
  try {
    inputsHash = sha256(canonicalJson(observation));
  } catch {
    // A source returned a value that cannot be hashed.
    observation.receipts = null;
    observation.staging = null;
    observation.isolation = null;
    inputsHash = sha256(canonicalJson(observation));
    reasons.add("receipt_unverifiable");
  }
  const sorted = [...reasons].sort();
  const decision = sorted.length ? "refused" : "would_grant_dry_run";
  const details = {
    classification,
    requiredClasses: coverage,
    tuple,
    policyVersion: policy.policyVersion,
    policyHash,
    inputsHash,
    bundleHash: computedBundleHash,
  };
  if (!ledger) return result(decision, sorted, details);

  const identity = gateIdentity({
    companyId: policy.companyId, repository: tuple.repository, prNumber: tuple.prNumber,
    baseRef: pr.baseRef, headSha: tuple.headSha, baseSha: tuple.baseSha, gate: GATE,
  });
  let recorded;
  try {
    recorded = await recordAttempt(ledger, identity, {
      gateIdentity: identity,
      policyVersion: policy.policyVersion,
      policyHash,
      inputsHash,
      dedupKey: attemptKey(inputsHash, decision, sorted),
      bundleHash: computedBundleHash,
      observedAt,
      evaluator: trustedSources?.evaluator ?? null,
    }, async () => ({ status: decision, reasons: sorted }));
  } catch (error) {
    // OSA787-FU-LEDGER-INTEGRITY: a ledger whose stored entries do not match
    // their own keys refuses; nothing is appended.
    if (!(error instanceof LedgerIntegrityError)) throw error;
    const refusal = [...new Set([...sorted, error.code])].sort();
    return result("refused", refusal, { ...details, gateIdentity: identity, ledgerWrite: "none" });
  }
  // OSA786-FU-3b: the decision returned is always the one evaluated now. The
  // ledger result only says what was written (OSA787-FU-LEDGER-API).
  if (recorded.write === "duplicate") {
    return result(decision, sorted, {
      ...details, gateIdentity: identity, ledgerWrite: "duplicate_input", duplicateOfAttempt: recorded.attempt,
    });
  }
  if (recorded.write !== "appended") throw new Error(`Unexpected ledger write ${recorded.write}.`);
  return result(decision, sorted, { ...details, gateIdentity: identity, ledgerWrite: "appended", ledgerEntry: recorded.entry });
}

// The effective policy for one target: every policy field the evaluator reads
// for it. Other targets are excluded, so editing them is not a new input here.
function effectivePolicyHash(policy, target) {
  const { mode, policyVersion, companyId, stagingHost, suites } = policy;
  return sha256(canonicalJson({ mode, policyVersion, companyId, stagingHost, suites, target }));
}

// Consumption check (C-4). A consumer re-reads the current PR snapshot and the
// trusted sources and calls this with the decision it holds. Any difference in
// head, base, review state, staging generation, CI, policy version or inputs,
// or any read failure, refuses with `stale_at_use`.
export async function verifyStagingDecisionAtUse(policy, decision, pr, bundle, trustedSources) {
  let current;
  try {
    current = await evaluateStagingApproval(policy, pr, bundle, trustedSources);
  } catch {
    current = null;
  }
  const fresh = current?.decision === "would_grant_dry_run" && decision?.decision === "would_grant_dry_run"
    && current.policyVersion === decision.policyVersion && current.inputsHash === decision.inputsHash
    && sameTuple(current.tuple, decision.tuple);
  return fresh
    ? { gate: GATE, decision: "current", reasons: [] }
    : { gate: GATE, decision: "refused", reasons: ["stale_at_use"] };
}
