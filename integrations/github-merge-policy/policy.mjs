const REPOSITORY = /^[a-z\d][a-z\d-]*\/[a-z\d_.-]+$/i;
export const SHA = /^[a-f\d]{40}$/;
export const PLAIN_DOCUMENT_EXTENSION = /\.(?:md|txt)$/i;
export const PROVIDERS = new Set(["anthropic", "openai", "google", "zai", "deepseek", "mistral", "xai"]);
const RISK_TERMS = new Map([
  ["auth", /(?:^|[^a-z\d])(?:auth|oauth\d*|authentication|authorization|login|logout|session|sessions|jwt|sso|saml|mfa|otp|credential|credentials|password|token|tokens|security|permission|permissions|polic(?:y|ies)|middleware)(?:[^a-z\d]|$)/i],
  ["migration", /(?:^|[^a-z\d])(?:migrate|migration|migrations|schema|schemas|ddl)(?:[^a-z\d]|$)/i],
  ["database", /(?:^|[^a-z\d])(?:database|databases|db|sql|mysql|postgres|sqlite|seeder|seeders|models?|repositories|repository|tenant|tenancy|tenants)(?:[^a-z\d]|$)/i],
]);

export function isPath(value) {
  return typeof value === "string" && /^[a-z\d_.@+/-]+$/i.test(value)
    && value.split("/").every((part) => part && part !== "." && part !== "..");
}

function isList(values, predicate) {
  return Array.isArray(values) && values.length > 0 && values.every(predicate)
    && new Set(values).size === values.length;
}

export function isText(value) {
  return typeof value === "string" && value.trim().length > 0;
}

export function validatePolicy(policy) {
  if (!policy || !["disabled", "dry_run"].includes(policy.mode) || !Array.isArray(policy.targets)) {
    throw new Error("Expected a merge policy with mode disabled or dry_run and a targets array.");
  }
  const scopes = new Set();
  for (const target of policy.targets) {
    if (!target || !REPOSITORY.test(target.repository ?? "") || !isPath(target.baseRef)
        || !isList(target.lowRiskPaths, (path) => typeof path === "string"
          && (path.endsWith("/") ? isPath(path.slice(0, -1)) : isPath(path) && PLAIN_DOCUMENT_EXTENSION.test(path)))
        || !isList(target.requiredChecks, isText)
        || !isList(target.reviewerIds, isText) || !isList(target.acceptorIds, isText)
        || (target.ctoMergeRecordActorId !== undefined && !isText(target.ctoMergeRecordActorId))) {
      throw new Error("Each target needs a repository, base ref, allowed document paths, required checks, reviewers and acceptors.");
    }
    const scope = `${target.repository.toLowerCase()}:${target.baseRef}`;
    if (scopes.has(scope)) throw new Error("A repository and base ref may have only one policy.");
    scopes.add(scope);
  }
  return policy;
}

function classify(files, target) {
  const categories = new Set();
  const outsideAllowlist = new Set();
  const unverifiedDocuments = new Set();
  for (const file of files) {
    for (const path of [file.path, file.previousPath].filter(Boolean)) {
      const searchable = path.replace(/([A-Z])([A-Z][a-z])/g, "$1 $2")
        .replace(/([a-z\d])([A-Z])/g, "$1 $2");
      for (const [category, pattern] of RISK_TERMS) {
        if (pattern.test(searchable)) categories.add(category);
      }
      if (!PLAIN_DOCUMENT_EXTENSION.test(path) || !target.lowRiskPaths.some((allowed) =>
        allowed.endsWith("/") ? path.startsWith(allowed) : path === allowed)) {
        outsideAllowlist.add(path);
      }
    }
    if (!outsideAllowlist.has(file.path) && file.documentPatchSafe !== true) unverifiedDocuments.add(file.path);
  }
  return {
    categories: [...categories],
    outsideAllowlist: [...outsideAllowlist],
    unverifiedDocuments: [...unverifiedDocuments],
  };
}

function matchesRevision(evidence, pr) {
  return evidence?.repository === pr.repository && evidence.number === pr.number
    && evidence.headSha === pr.headSha && evidence.baseSha === pr.baseSha;
}

function checkEvidence(pr, target, evidence) {
  if (!matchesRevision(evidence, pr)) return ["missing_or_stale_evidence"];
  const blockers = [];
  if (!Array.isArray(evidence.checks)) return ["missing_test_receipts"];
  for (const name of target.requiredChecks) {
    const checks = evidence.checks.filter((check) => check?.name === name);
    if (checks.length !== 1 || checks[0].conclusion !== "success" || !isText(checks[0].reference)) {
      blockers.push(`check_required:${name}`);
    }
  }
  const { implementation, review, acceptance, ctoMergeRecord } = evidence;
  const attributed = Array.isArray(implementation) && implementation.length > 0
    && implementation.every((actor) => isText(actor?.actorId) && PROVIDERS.has(actor?.provider));
  const authors = new Set(attributed ? implementation.map((actor) => actor.actorId) : []);
  if (!attributed || review?.outcome !== "accepted" || review.transport !== "claude_acp"
      || review.provider !== "anthropic" || implementation.some((actor) => actor.provider === review.provider)
      || authors.has(review.actorId) || !target.reviewerIds.includes(review.actorId)
      || !isText(review.reference)) {
    blockers.push("independent_claude_acp_review_required");
  }
  if (acceptance?.outcome !== "accepted" || !target.acceptorIds.includes(acceptance.actorId)
      || authors.has(acceptance.actorId) || acceptance.actorId === review?.actorId
      || !isText(acceptance.reference)) {
    blockers.push("lead_acceptance_required");
  }
  if (target.ctoMergeRecordActorId
      && (ctoMergeRecord?.outcome !== "accepted" || ctoMergeRecord.actorId !== target.ctoMergeRecordActorId
        || !isText(ctoMergeRecord.reference))) blockers.push("cto_merge_record_required");
  return blockers;
}

export function githubCheckBlockers(pr) {
  if (!Array.isArray(pr.githubChecks) || !Array.isArray(pr.requiredGithubChecks)
      || pr.githubChecks.some((check) => check.conclusion !== "success")) {
    return ["github_checks_unavailable_or_not_successful"];
  }
  return pr.requiredGithubChecks.flatMap((check) => {
    // The status rollup lacks app IDs. An app-pinned requirement is advisory
    // only and must be resolved through the normal GitHub merge flow.
    if (check.appPinned) return [`github_check_source_unverified:${check.name}`];
    return pr.githubChecks.some((actual) => actual.name === check.name)
      ? []
      : [`required_github_check_missing:${check.name}`];
  });
}

export function evaluateMergePolicy(policy, pr, evidence, { requireConfiguredTarget = true } = {}) {
  const result = (decision, reasons, details = {}) => ({
    mode: policy.mode,
    repository: pr.repository,
    number: pr.number,
    headSha: pr.headSha,
    baseSha: pr.baseSha,
    decision,
    reasons,
    ownerApprovalRequired: false,
    ...details,
  });
  if (policy.mode !== "dry_run") return result("disabled", ["policy_disabled"]);
  const target = policy.targets.find((entry) => entry.repository.toLowerCase() === pr.repository
    && entry.baseRef === pr.baseRef);
  if (!target && requireConfiguredTarget) return result("out_of_scope", ["repository_or_branch_not_configured"]);
  if (!Array.isArray(pr.files) || pr.files.length === 0
      || pr.files.some((file) => !isPath(file?.path)
        || (file.previousPath !== undefined && !isPath(file.previousPath)))) {
    return result("owner_approval_required", ["incomplete_change_evidence"], { ownerApprovalRequired: true });
  }
  const risk = classify(pr.files, target ?? { lowRiskPaths: [] });
  const reasons = risk.categories.map((category) => `sensitive_change:${category}`);
  if (!target) reasons.push("repository_or_branch_not_configured");
  if (risk.outsideAllowlist.length) reasons.push("outside_low_risk_allowlist");
  if (risk.unverifiedDocuments.length) reasons.push("document_patch_missing_or_contains_active_content");
  if (!SHA.test(pr.headSha) || !SHA.test(pr.baseSha) || pr.filesComplete !== true) {
    reasons.push("incomplete_change_evidence");
  }
  if (reasons.length) {
    return result("owner_approval_required", reasons, { ...risk, ownerApprovalRequired: true });
  }
  if (pr.state !== "OPEN" || pr.draft !== false) return result("hold", ["pull_request_not_open_and_ready"]);
  const blockers = [...checkEvidence(pr, target, evidence), ...githubCheckBlockers(pr)];
  if (pr.hasUnresolvedThreads !== false) blockers.push("review_threads_unresolved_or_unavailable");
  if (pr.reviewDecision === "CHANGES_REQUESTED") blockers.push("github_changes_requested");
  if (blockers.length) return result("hold", blockers);
  if (pr.mergeState === "CLEAN" && pr.reviewDecision === "APPROVED") return result("normal_merge", []);
  if (pr.mergeState !== "BLOCKED" || pr.reviewDecision !== "REVIEW_REQUIRED") {
    return result("hold", ["github_merge_state_not_review_blocked"]);
  }
  return result("admin_merge_candidate", ["low_risk_tests_and_review_verified"]);
}
