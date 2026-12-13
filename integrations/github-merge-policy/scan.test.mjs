import assert from "node:assert/strict";
import { generateKeyPairSync, verify } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { authorizeOrganizationApp, authorizeReadOnlyApp } from "./github-app.mjs";
import { validatePolicy } from "./policy.mjs";
import { scanOrganization } from "./scan-organization.mjs";
import { loadEvidence, runScan, scanPullRequests } from "./scan.mjs";

const repository = "example/project";
const permissions = Object.fromEntries(
  ["checks", "contents", "metadata", "pull_requests", "statuses"].map((name) => [name, "read"]),
);
const { privateKey: key, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const identity = { appId: "1", installationId: "2", repositoryId: "3", repository, key };
const registration = { id: 1, installations_count: 1, events: [], owner: { login: "example" }, permissions };
const installation = {
  id: 2, app_id: 1, target_type: "Organization", repository_selection: "selected", suspended_at: null, account: { login: "example" }, permissions,
};
const repo = { id: 3, full_name: repository };

test("uses one repository and read-only permissions when minting an app token", async () => {
  const calls = [];
  const token = await authorizeReadOnlyApp(identity, async (path, auth, body, method) => {
    calls.push([path, method]);
    if (path === "/installation/token") {
      assert.equal(method, "DELETE");
      assert.equal(auth, "metadata-token");
      return;
    }
    if (path === "/installation/repositories?per_page=2") {
      assert.ok(["metadata-token", "fixture-token"].includes(auth));
      return { total_count: 1, repositories: [repo] };
    }
    const [header, payload, signature] = auth.split(".");
    assert.equal(verify("RSA-SHA256", Buffer.from(`${header}.${payload}`),
      publicKey, Buffer.from(signature, "base64url")), true);
    const claims = JSON.parse(Buffer.from(payload, "base64url"));
    assert.equal(claims.iss, 1);
    assert.ok(claims.exp - claims.iat <= 600 && claims.iat <= Math.floor(Date.now() / 1000));
    if (path === "/app") return registration;
    if (path === "/app/installations/2") return installation;
    assert.equal(path, "/app/installations/2/access_tokens");
    if (!body.repository_ids) {
      assert.deepEqual(body, { permissions: { metadata: "read" } });
      return { token: "metadata-token", permissions: body.permissions };
    }
    assert.deepEqual(body, { repository_ids: [3], permissions });
    return { token: "fixture-token", permissions };
  });
  assert.equal(token, "fixture-token");
  assert.equal(calls.length, 7);
});

test("rejects writable, unscoped, or mismatched identities", async () => {
  const cases = [
    ["/app", { ...registration, permissions: { ...permissions, pull_requests: "write" } }],
    ["/app", { ...registration, events: ["pull_request"] }],
    ["/app", { ...registration, id: 99 }],
    ["/app", { ...registration, installations_count: 2 }],
    ["/app", { ...registration, events: undefined }],
    ["/app", { ...registration, owner: { login: "other" } }],
    ["/app/installations/2", { ...installation, repository_selection: "all" }],
    ["/app/installations/2", { ...installation, suspended_at: "2026-12-13T00:00:00Z" }],
    ["/app/installations/2", { ...installation, account: { login: "other" } }],
    ["/app/installations/2", { ...installation, id: 99 }],
    ["/app/installations/2", { ...installation, app_id: 99 }],
    ["/app/installations/2", { ...installation, permissions: { ...permissions, contents: "write" } }],
    ["/app/installations/2", { ...installation, permissions: { ...permissions, issues: "read" } }],
    ["/app/installations/2/access_tokens", { token: "fixture-token", permissions: { ...permissions, issues: "write" } }],
    ["/app/installations/2/access_tokens", { token: "", permissions }],
    ["/installation/repositories?per_page=2", { total_count: 2, repositories: [repo, { id: 5 }] }],
    ["/installation/repositories?per_page=2", { total_count: 1, repositories: [] }],
    ["/installation/repositories?per_page=2", { total_count: 1, repositories: [{ ...repo, id: 9 }] }],
    ["/installation/repositories?per_page=2", { total_count: 1, repositories: [{ ...repo, full_name: "example/other" }] }],
  ];
  const standard = {
    "/app": registration,
    "/app/installations/2": installation,
    "/app/installations/2/access_tokens": { token: "fixture-token", permissions },
    "/installation/repositories?per_page=2": { total_count: 1, repositories: [repo] },
  };
  const messages = {
    "/app": /must be repository-owner managed/,
    "/app/installations/2": /must match the configured repository selection/,
    "/app/installations/2/access_tokens": /did not issue a verified read-only/,
    "/installation/repositories?per_page=2": /must expose exactly the configured repository/,
  };
  for (const [path, response] of cases) {
    await assert.rejects(authorizeReadOnlyApp(identity, async (url, _token, body) => {
      if (url === "/app/installations/2/access_tokens" && !body.repository_ids) {
        return { token: "metadata-token", permissions: body.permissions };
      }
      return url === path ? response : standard[url];
    }),
      messages[path]);
  }
});

test("organization-wide installation still issues and verifies a one-repository token", async () => {
  const calls = [];
  const token = await authorizeReadOnlyApp({ ...identity, repositorySelection: "all" }, async (path, auth, body) => {
    calls.push(path);
    if (path === "/app") return registration;
    if (path === "/app/installations/2") return { ...installation, repository_selection: "all" };
    if (path === "/app/installations/2/access_tokens") {
      assert.deepEqual(body, { repository_ids: [3], permissions });
      return { token: "scoped-token", permissions };
    }
    assert.equal(path, "/installation/repositories?per_page=2");
    assert.equal(auth, "scoped-token");
    return { total_count: 1, repositories: [repo] };
  });
  assert.equal(token, "scoped-token");
  assert.equal(calls.filter((path) => path.endsWith("/access_tokens")).length, 1);
});

test("scans each open PR once, keeps sensitive changes held and reports unavailable evidence", async () => {
  const baseSha = "a".repeat(40);
  const headSha = "b".repeat(40);
  const view = (number) => ({
    number, state: "OPEN", isDraft: false, mergeStateStatus: "BLOCKED", reviewDecision: "REVIEW_REQUIRED",
    changedFiles: 1, baseRefName: "production", headRefOid: headSha, statusCheckRollup: [],
  });
  const policy = validatePolicy({ mode: "dry_run", targets: [{
    repository, baseRef: "production", requiredChecks: ["build"],
    reviewerIds: ["reviewer"], acceptorIds: ["lead"], lowRiskPaths: ["docs/"],
  }] });
  const [target] = policy.targets;
  const refs = new Map([[11, "config/auth.php"], [12, "database/dump.sql"], [13, "database/migrations/move.sql"]]);
  const starts = new Map();
  const read = async (args) => {
    if (args[1] === "view") {
      const number = Number(args[2]);
      starts.set(number, (starts.get(number) ?? 0) + 1);
      if (number === 14) throw new Error("GitHub read failed");
      return view(number);
    }
    if (args[1] === "graphql") return [{ data: { repository: { pullRequest: {
      reviewThreads: { nodes: [], pageInfo: { hasNextPage: false } },
    } } } }];
    assert.deepEqual(args.slice(0, 3), ["api", "--method", "GET"]);
    const path = args[3];
    if (path.endsWith("/pulls/14")) throw new Error("GitHub read failed");
    if (path.includes("/pulls?")) return [[{ number: 11 }, { number: 12 }], [{ number: 13 }, { number: 14 }]];
    if (path.includes("/files?")) {
      const number = Number(path.match(/pulls\/(\d+)\//)[1]);
      return [[{ filename: refs.get(number), status: "modified" }]];
    }
    if (path.includes("/rules/")) return [[]];
    return { protected: false, commit: { sha: baseSha } };
  };
  const report = await scanPullRequests(policy, target, { read });
  assert.equal(report.mode, "dry_run");
  assert.equal(report.partial, true);
  assert.ok(report.results.every((result) => result.ownerApprovalRequired === true));
  assert.deepEqual(report.results.map((result) => result.reasons[0]), [
    "sensitive_change:auth", "sensitive_change:database", "sensitive_change:migration",
    "github_read_or_evidence_unavailable",
  ]);
  assert.deepEqual([...starts], [[11, 2], [12, 2], [13, 2], [14, 1]]);
  await assert.rejects(scanPullRequests({ ...policy, mode: "disabled" }, target, { read }));
  await assert.rejects(scanPullRequests(policy, target, { numbers: [11, 11], read }));
  await assert.rejects(scanPullRequests(policy, target, { numbers: [-1], read }));
  assert.deepEqual((await scanPullRequests(policy, target, { read: async () => [[]] })).results, []);
  const invalidReceipt = await scanPullRequests(policy, target, {
    numbers: [11], read, evidence: async () => JSON.parse("invalid JSON"),
  });
  assert.equal(invalidReceipt.partial, true);
  assert.deepEqual(invalidReceipt.results[0].reasons, ["github_read_or_evidence_unavailable"]);
  const twoTargets = validatePolicy({ ...policy, targets: [target, { ...target, baseRef: "stage" }] });
  const outOfScope = await scanPullRequests(twoTargets, target, {
    numbers: [11],
    read: async (args) => args[1] === "view" ? { ...view(11), baseRefName: "stage" } : read(args),
    evidence: async () => assert.fail("A different branch must never load evidence for this scan."),
  });
  assert.equal(outOfScope.baseRef, "production");
  assert.equal(outOfScope.results[0].decision, "out_of_scope");
});

test("CLI validates scope before authorization and reports a partial scan", async (context) => {
  const dir = await mkdtemp(join(tmpdir(), "merge-policy-test-"));
  context.after(() => rm(dir, { force: true, recursive: true }));
  const policyFile = join(dir, "policy.json");
  const keyFile = join(dir, "key");
  const fixture = { mode: "dry_run", targets: [{
    repository, baseRef: "production", requiredChecks: ["build"],
    reviewerIds: ["reviewer"], acceptorIds: ["lead"], lowRiskPaths: ["docs/"],
  }] };
  await writeFile(policyFile, JSON.stringify(fixture));
  await writeFile(keyFile, "test-key");
  const args = (repo = repository, base = "production") => [
    "--policy", policyFile, "--repo", repo, "--base-ref", base, "--private-key", keyFile,
  ];
  const neverAuthorize = { authorize: () => assert.fail("validation must stop before authorization") };
  await assert.rejects(runScan(args("example/other"), neverAuthorize), /requires a dry-run target/);
  await assert.rejects(runScan(args(repository, "staging"), neverAuthorize), /requires a dry-run target/);
  for (const invalid of ["0", "1.5", "9007199254740993"]) {
    await assert.rejects(runScan([...args(), "--pr", invalid], neverAuthorize), /Expected positive/);
  }
  assert.deepEqual(await runScan([...args(), "--pr", "11"], {
    authorize: async () => "test-token",
    revoke: async (token) => assert.equal(token, "test-token"),
    scan: async (_policy, _target, { numbers }) => {
      assert.deepEqual(numbers, [11]);
      return { partial: true };
    },
  }), { report: { partial: true }, exitCode: 2 });

  assert.equal(await loadEvidence(dir, 11), undefined);
  await writeFile(join(dir, "11.json"), '{"secret-fixture-marker":');
  await assert.rejects(loadEvidence(dir, 11), SyntaxError);
  const scannerSource = new URL("./scan.mjs", import.meta.url).href;
  const stdinProbe = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { runScan } from ${JSON.stringify(scannerSource)};
    await runScan(process.argv.slice(1), {
      authorize: ({ key }) => {
        if (key.toString("utf8") !== "fixture-stdin-key") process.exit(1);
        return "fixture-token";
      },
      revoke: async () => {},
      scan: () => ({ partial: false }),
    });
  `, "--", ...args().slice(0, -2), "--private-key", "-"],
  { input: "fixture-stdin-key", encoding: "utf8" });
  assert.equal(stdinProbe.status, 0, stdinProbe.stderr);
  await writeFile(policyFile, JSON.stringify({ ...fixture, mode: "disabled" }));
  await assert.rejects(runScan(args(), neverAuthorize), /requires a dry-run target/);
  const entry = fileURLToPath(new URL("./scan.mjs", import.meta.url));
  const result = spawnSync(process.execPath, [entry, ...args()], { encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr.trim(),
    "Dry-run scan stopped. Check deployment configuration and read-only GitHub App access.");
});

test("discovers all installed repositories with metadata and scopes each scan token", async () => {
  const installed = Array.from({ length: 101 }, (_, offset) => ({
    id: offset + 3, name: `repo-${offset}`, full_name: `example/repo-${offset}`, owner: { login: "Example" },
  }));
  const revoked = [];
  const issues = [];
  let inventory = installed;
  const api = async (path, token, body, method) => {
    if (path === "/app") return registration;
    if (path === "/app/installations/2") return { ...installation, repository_selection: "all" };
    if (path.endsWith("/access_tokens")) {
      issues.push(body);
      return { token: body.repository_ids ? `token-${body.repository_ids[0]}` : "inventory", permissions: body.permissions };
    }
    if (path.endsWith("/token")) {
      assert.equal(method, "DELETE");
      revoked.push(token);
      return;
    }
    if (path.includes("per_page=100")) {
      assert.equal(token, "inventory");
      const page = Number(new URL(path, "https://example.com").searchParams.get("page"));
      return { total_count: inventory.length, repositories: inventory.slice((page - 1) * 100, page * 100) };
    }
    assert.equal(path, "/installation/repositories?per_page=2");
    return { total_count: 1, repositories: inventory.filter((item) => token === `token-${item.id}`) };
  };
  const config = { ...identity, organization: "Example" };
  const first = await authorizeOrganizationApp(config, api);
  assert.equal(first.repositories.length, 101);
  assert.throws(() => first.authorize("other/project"), /outside the discovered installation/);
  const token = await first.authorize("example/repo-100");
  await first.revoke(token);
  assert.deepEqual(issues, [{ permissions: { metadata: "read" } }, { repository_ids: [103], permissions }]);
  assert.deepEqual(revoked, ["inventory", "token-103"]);

  const future = { id: 104, name: "new", full_name: "example/new", owner: { login: "example" } };
  inventory = [...installed, future];
  const second = await authorizeOrganizationApp(config, api);
  assert.ok(second.repositories.includes("example/new"));
  assert.equal(second.repositories.length, 102);
  inventory = [...installed, { ...future, owner: { login: "other" } }];
  await assert.rejects(authorizeOrganizationApp(config, api), /invalid or out-of-scope/);
  assert.equal(revoked.at(-1), "inventory");
});

test("scans all branches with isolated tokens and never qualifies an unconfigured target", async () => {
  const names = ["example/new", "example/project", "example/unavailable"];
  const released = [];
  const source = {
    repositories: names,
    authorize: async (repo) => repo,
    revoke: async (token) => { released.push(token); },
  };
  const policy = validatePolicy({ mode: "dry_run", targets: [] });
  const base = { protected: false, commit: { sha: "a".repeat(40) } };
  const paths = ["auth/callback.php", "data/DatabaseClient.php", "schema/migrations/v2.sql", "docs/guide.md"];
  const read = async (args, token) => {
    if (args[1] === "view") {
      assert.ok(args.includes(`github.com/${token}`));
      return { number: Number(args[2]), state: "OPEN", isDraft: false, baseRefName: "custom",
        headRefOid: "b".repeat(40), changedFiles: 1, statusCheckRollup: [] };
    }
    if (args[1] === "graphql") {
      assert.ok(args.includes(`repo=${token.split("/")[1]}`));
      return [{ data: { repository: { pullRequest: {
        reviewThreads: { nodes: [], pageInfo: { hasNextPage: false } },
      } } } }];
    }
    const path = args[3];
    assert.ok(path.startsWith(`repos/${token}/`));
    if (path.includes("/pulls?")) {
      assert.ok(!path.includes("base="));
      if (token === "example/unavailable") throw new Error("Read failed");
      return token === "example/new" ? [paths.map((_, index) => ({ number: index + 1 }))] : [[]];
    }
    if (path.includes("/files?")) {
      const number = Number(path.match(/pulls\/(\d+)\//)[1]);
      return [[{ filename: paths[number - 1], status: "modified" }]];
    }
    if (path.includes("/rules/")) return [[]];
    return base;
  };
  const report = await scanOrganization(policy, "example", source, {
    read, evidence: async () => assert.fail("Unconfigured targets cannot load qualification evidence."),
  });
  assert.ok(report.partial);
  assert.deepEqual(released.sort(), names);
  const [newRepo, empty, unavailable] = report.repositories;
  assert.ok(newRepo.results.every((entry) => entry.ownerApprovalRequired));
  assert.deepEqual(newRepo.results.map((entry) => entry.reasons[0]), [
    "sensitive_change:auth", "sensitive_change:database", "sensitive_change:migration", "repository_or_branch_not_configured",
  ]);
  assert.deepEqual(empty.results, []);
  assert.equal(empty.partial, false);
  assert.equal(unavailable.partial, true);
});

test("REST fallback classifies sensitive PRs while keeping unverified review data on hold", async () => {
  const policy = validatePolicy({ mode: "dry_run", targets: [{
    repository, baseRef: "production", requiredChecks: ["build"],
    reviewerIds: ["reviewer"], acceptorIds: ["lead"], lowRiskPaths: ["docs/"],
  }] });
  const baseSha = "a".repeat(40);
  const headSha = "b".repeat(40);
  let prViews = 0;
  const read = async (args) => {
    if (args[1] === "view") {
      prViews++;
      throw new Error("GraphQL access denied for fork status");
    }
    assert.equal(args[1], "--method");
    const endpoint = args[3];
    if (endpoint.endsWith("/pulls/12")) {
      return { number: 12, state: "open", draft: false, changed_files: 1,
        base: { ref: "production" }, head: { sha: headSha } };
    }
    if (endpoint.includes("/files?")) return [[{ filename: "config/auth.php", status: "modified" }]];
    if (endpoint.includes("/rules/")) return [[]];
    return { protected: false, commit: { sha: baseSha } };
  };
  const report = await scanPullRequests(policy, policy.targets[0], { numbers: [12], read });
  assert.equal(report.partial, false);
  assert.equal(prViews, 1);
  const [risk] = report.results;
  assert.equal(risk.ownerApprovalRequired, true);
  assert.deepEqual(risk.reasons, ["sensitive_change:auth", "outside_low_risk_allowlist"]);
  assert.equal(risk.headSha, headSha);
  assert.equal(risk.baseSha, baseSha);
});
