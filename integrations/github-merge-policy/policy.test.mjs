import assert from "node:assert/strict";
import { test } from "node:test";
import { fetchPullRequest } from "./github.mjs";
import { evaluateMergePolicy, validatePolicy } from "./policy.mjs";

const baseSha = "a".repeat(40);
const headSha = "b".repeat(40);
const repository = "osarh-admin/osarh-pro";
const policy = validatePolicy({
  mode: "dry_run",
  targets: [{
    repository,
    baseRef: "production",
    lowRiskPaths: ["docs/"],
    requiredChecks: ["focused", "docs"],
    reviewerIds: ["tech-lead"],
    acceptorIds: ["delivery-lead"],
    ctoMergeRecordActorId: "cto",
  }],
});

const pr = {
  repository, number: 100, baseRef: "production", baseSha, headSha,
  state: "OPEN", draft: false, mergeState: "BLOCKED", reviewDecision: "REVIEW_REQUIRED",
  hasUnresolvedThreads: false, githubChecks: [{ name: "ci", conclusion: "success" }], filesComplete: true,
  requiredGithubChecks: [{ name: "ci", appPinned: false }],
  files: [{ path: "docs/guide.md", documentPatchSafe: true }],
};
const evidence = {
  repository, number: 100, baseSha, headSha,
  implementation: [{ actorId: "worker", provider: "openai" }],
  checks: [
    { name: "focused", conclusion: "success", reference: "test:1" },
    { name: "docs", conclusion: "success", reference: "test:2" },
  ],
  review: { actorId: "tech-lead", provider: "anthropic", transport: "claude_acp", outcome: "accepted", reference: "review:1" },
  acceptance: { actorId: "delivery-lead", outcome: "accepted", reference: "acceptance:1" },
  ctoMergeRecord: { actorId: "cto", outcome: "accepted", reference: "cto:1" },
};

test("qualifies a review-blocked low-risk PR with exact revision receipts", () => {
  assert.equal(evaluateMergePolicy(policy, pr, evidence).decision, "admin_merge_candidate");
  assert.equal(evaluateMergePolicy(policy, { ...pr, mergeState: "CLEAN", reviewDecision: "APPROVED" }, evidence).decision,
    "normal_merge");
});

test("holds for missing, failed, duplicate or stale test and review evidence", () => {
  for (const candidate of [
    undefined,
    { ...evidence, headSha: "c".repeat(40) },
    { ...evidence, baseSha: "c".repeat(40) },
    { ...evidence, number: 101 },
    { ...evidence, checks: [evidence.checks[1]] },
    { ...evidence, checks: [{ ...evidence.checks[0], conclusion: "failure" }, evidence.checks[1]] },
    { ...evidence, checks: [...evidence.checks, evidence.checks[0]] },
    { ...evidence, review: undefined },
    { ...evidence, review: { ...evidence.review, actorId: "worker" } },
    { ...evidence, implementation: [{ actorId: "worker", provider: "claude" }] },
    { ...evidence, implementation: [...evidence.implementation, { actorId: "co-author", provider: "anthropic" }] },
    { ...evidence, review: { ...evidence.review, outcome: "changes_requested" } },
    { ...evidence, acceptance: undefined },
    { ...evidence, ctoMergeRecord: undefined },
  ]) {
    assert.equal(evaluateMergePolicy(policy, pr, candidate).decision, "hold");
  }
});

test("never qualifies auth, database, migrations or unknown paths from passing receipts", () => {
  for (const [path, category] of [
    ["source/routes/academy-oauth.php", "auth"],
    ["source/app/Models/Tenant/Website.php", "database"],
    ["source/database/migrations/new.php", "migration"],
    ["docs/auth/config.md", "auth"],
    ["docs/JWTConfig.md", "auth"],
    ["source/resources/views/a.blade.php", null],
  ]) {
    const result = evaluateMergePolicy(policy, { ...pr, files: [{ path, documentPatchSafe: true }] },
      { ...evidence, ownerApproval: { outcome: "approved" } });
    assert.equal(result.decision, "owner_approval_required", path);
    assert.equal(result.ownerApprovalRequired, true);
    if (category) assert.ok(result.reasons.includes(`sensitive_change:${category}`), path);
  }
});

test("holds unknown, incomplete or conflicting GitHub states", () => {
  for (const changes of [
    { hasUnresolvedThreads: true }, { hasUnresolvedThreads: null },
    { githubChecks: [{ name: "ci", conclusion: "failure" }] },
    { githubChecks: [] }, { requiredGithubChecks: null },
    { requiredGithubChecks: [{ name: "ci", appPinned: true }] },
    { reviewDecision: "CHANGES_REQUESTED" }, { mergeState: "DIRTY" },
    { draft: true }, { state: "MERGED" },
  ]) {
    assert.equal(evaluateMergePolicy(policy, { ...pr, ...changes }, evidence).decision, "hold");
  }
  for (const changes of [
    { filesComplete: false }, { files: [] },
    { files: [{ path: "docs/guide.md", previousPath: "source/config/auth.php", documentPatchSafe: true }] },
    { files: [{ path: "docs/guide.md", documentPatchSafe: false }] },
  ]) {
    assert.equal(evaluateMergePolicy(policy, { ...pr, ...changes }, evidence).decision, "owner_approval_required");
  }
  assert.equal(evaluateMergePolicy(policy, { ...pr, baseRef: "staging" }, evidence).decision, "out_of_scope");
  assert.equal(evaluateMergePolicy({ ...policy, mode: "disabled" }, pr, evidence).decision, "disabled");
  assert.throws(() => validatePolicy({ ...policy, mode: "auto" }));
});

test("reads a complete revision and rejects drift and active document markup", async () => {
  const view = {
    number: 100, state: "OPEN", isDraft: false, mergeStateStatus: "BLOCKED", reviewDecision: "REVIEW_REQUIRED",
    baseRefName: "production", headRefOid: headSha, changedFiles: 1, statusCheckRollup: [],
  };
  let branchSha = baseSha;
  let moveBaseAfterFiles = false;
  let patch = "@@ -1 +1 @@\n-Old text\n+New text";
  let gitMode = "100644";
  let rules = [[]];
  const requests = [];
  const github = async (args) => {
    requests.push(args);
    if (args[0] === "pr" && args[1] === "view") return view;
    if (args[1] === "graphql") return [{ data: { repository: { pullRequest: { reviewThreads: {
      nodes: [], pageInfo: { hasNextPage: false },
    } } } } }];
    if (args[3].includes("/pulls/")) {
      if (moveBaseAfterFiles) branchSha = "c".repeat(40);
      return [{ filename: "docs/guide.md", status: "modified", additions: 1, deletions: 1, patch }];
    }
    if (args[3].includes("/git/trees/")) {
      return { truncated: false, tree: [{ path: "docs/guide.md", type: "blob", mode: gitMode }] };
    }
    if (args[3].includes("/rules/")) return rules;
    return { protected: true, protection: { required_status_checks: { contexts: [] } }, commit: { sha: branchSha } };
  };
  const read = () => fetchPullRequest(repository, 100, github);
  assert.equal(evaluateMergePolicy(policy, await read(), evidence).decision, "admin_merge_candidate");
  patch = "@@ -1 +1 @@\n-Old text\n+<script>doSomething()</script>";
  assert.equal(evaluateMergePolicy(policy, await read(), evidence).decision, "owner_approval_required");
  patch = "@@ -1 +1 @@\n-Old text";
  assert.equal(evaluateMergePolicy(policy, await read(), evidence).decision, "owner_approval_required");
  patch = "@@ -1 +1 @@\n-Old text\n+New text";
  gitMode = "120000";
  assert.equal(evaluateMergePolicy(policy, await read(), evidence).decision, "owner_approval_required");
  gitMode = "100644";
  rules = [[{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "unreported" }] } }]];
  assert.ok(evaluateMergePolicy(policy, await read(), evidence).reasons.includes("required_github_check_missing:unreported"));
  rules = [[]];
  moveBaseAfterFiles = true;
  assert.ok(evaluateMergePolicy(policy, await read(), evidence).reasons.includes("incomplete_change_evidence"));
  assert.ok(evaluateMergePolicy(policy, await read(), evidence).reasons.includes("missing_or_stale_evidence"));
  assert.ok(requests.every((args) => args[1] === "view" || args[1] === "graphql"
    || (args[1] === "--method" && args[2] === "GET")));
});

test("reads large PR file lists in bounded pages and holds a truncated list", async () => {
  const base = { protected: false, commit: { sha: baseSha } };
  const view = { number: 100, state: "OPEN", isDraft: false, baseRefName: "production",
    headRefOid: headSha, changedFiles: 101, statusCheckRollup: [] };
  const filePages = [];
  let omitLast = false;
  const read = async (args) => {
    if (args[1] === "view") return view;
    if (args[1] === "graphql" || args[3].includes("/rules/")) return [[]];
    if (!args[3].includes("/files?")) return base;
    assert.equal(args[4], "--jq");
    const page = Number(new URL(args[3], "https://example.com").searchParams.get("page"));
    filePages.push(page);
    if (page === 2) return omitLast ? [] : [{ filename: "src/Auth.php", status: "modified" }];
    return Array.from({ length: 100 }, (_, index) => ({ filename: `src/file${index}.php`, status: "modified" }));
  };
  const complete = await fetchPullRequest(repository, 100, read);
  assert.deepEqual(filePages, [1, 2]);
  assert.ok(complete.filesComplete);
  assert.ok(evaluateMergePolicy(policy, complete, evidence).reasons.includes("sensitive_change:auth"));

  omitLast = true;
  const incomplete = await fetchPullRequest(repository, 100, read);
  assert.equal(incomplete.filesComplete, false);
  assert.ok(evaluateMergePolicy(policy, incomplete, evidence).reasons.includes("incomplete_change_evidence"));
});
