import { stagingObserver } from "./staging-scan.mjs";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { authorizeReadOnlyApp, revokeInstallationToken } from "./github-app.mjs";
import { fetchPullRequest, gh } from "./github.mjs";
import { evaluateMergePolicy, validatePolicy } from "./policy.mjs";

export async function listOpenPullRequests(repository, baseRef, read) {
  const base = baseRef ? `&base=${encodeURIComponent(baseRef)}` : "";
  const pages = await read(["api", "--method", "GET",
    `repos/${repository}/pulls?state=open${base}&per_page=100`, "--paginate", "--slurp"]);
  if (!Array.isArray(pages) || !pages.length || !pages.every(Array.isArray)) {
    throw new Error("The open PR list was unavailable.");
  }
  return pages.flat().map((entry) => entry.number);
}

export async function scanRepositoryPullRequests(policy, repository, {
  baseRef, numbers, read = gh, evidence = async () => undefined, requireConfiguredTarget = true,
} = {}) {
  if (policy.mode !== "dry_run") throw new Error("Scan requires a dry-run policy.");
  numbers ??= await listOpenPullRequests(repository, baseRef, read);
  if (new Set(numbers).size !== numbers.length || !numbers.every((number) =>
    Number.isSafeInteger(number) && number > 0)) {
    throw new Error("The PR list could not be verified.");
  }
  const observe = stagingObserver(policy.staging,repository,read);
  const results = [];
  for (const number of numbers) {
    try {
      const pr = await fetchPullRequest(repository, number, read);
      const target = policy.targets.find((entry) => entry.repository.toLowerCase() === repository
        && entry.baseRef === pr.baseRef);
      const saved = target ? await evidence(number) : undefined;
      const result = evaluateMergePolicy(policy, pr, saved, { requireConfiguredTarget });
      if (target && observe) result.staging = await observe(pr, saved?.stagingBundle);
      results.push(result);
    } catch {
      results.push({ mode: "dry_run", repository, number, decision: "owner_approval_required",
        reasons: ["github_read_or_evidence_unavailable"], ownerApprovalRequired: true });
    }
  }
  return { mode: "dry_run", repository, ...(baseRef ? { baseRef } : {}), checkedAt: new Date().toISOString(),
    partial: results.some((entry) => entry.reasons.includes("github_read_or_evidence_unavailable")), results };
}

export async function scanPullRequests(policy, target, options = {}) {
  if (!policy.targets.includes(target)) throw new Error("Scan requires a dry-run target.");
  return scanRepositoryPullRequests({ ...policy, targets: [target] }, target.repository.toLowerCase(),
    { ...options, baseRef: target.baseRef });
}

export async function loadEvidence(dir, number) {
  if (!dir) return undefined;
  try {
    return JSON.parse(await readFile(join(dir, `${number}.json`), "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
}

export async function runScan(args, {
  authorize = authorizeReadOnlyApp, revoke = revokeInstallationToken, scan = scanPullRequests,
} = {}) {
  const { values } = parseArgs({ args, options: {
    policy: { type: "string" }, repo: { type: "string" }, "base-ref": { type: "string" },
    "app-id": { type: "string" }, "installation-id": { type: "string" },
    "repository-id": { type: "string" }, "private-key": { type: "string" },
    "repository-selection": { type: "string", default: "selected" },
    "evidence-dir": { type: "string" }, pr: { type: "string", multiple: true },
  } });
  const policy = validatePolicy(JSON.parse(await readFile(values.policy, "utf8")));
  const target = policy.targets.find((entry) =>
    entry.repository.toLowerCase() === values.repo?.toLowerCase() && entry.baseRef === values["base-ref"]);
  if (policy.mode !== "dry_run" || !target) throw new Error("Scan requires a dry-run target.");
  if (values.pr?.some((number) => !/^[1-9]\d*$/.test(number) || !Number.isSafeInteger(Number(number)))) {
    throw new Error("Expected positive pull request numbers.");
  }
  const previousToken = process.env.GH_TOKEN;
  const token = await authorize({
    appId: values["app-id"], installationId: values["installation-id"], repositoryId: values["repository-id"],
    repository: target.repository,
    repositorySelection: values["repository-selection"],
    key: values["private-key"] === "-" ? readFileSync(0) : await readFile(values["private-key"]),
  });
  process.env.GH_TOKEN = token;
  try {
    const report = await scan(policy, target, {
      numbers: values.pr?.map(Number),
      evidence: (number) => loadEvidence(values["evidence-dir"], number),
    });
    return { report, exitCode: report.partial ? 2 : 0 };
  } finally {
    if (previousToken === undefined) delete process.env.GH_TOKEN;
    else process.env.GH_TOKEN = previousToken;
    await revoke(token);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runScan(process.argv.slice(2)).then(({ report, exitCode }) => {
    console.log(JSON.stringify(report, null, 2));
    process.exitCode = exitCode;
  }).catch(() => {
    // GitHub CLI, credential, and parser exceptions can include secrets.
    console.error("Dry-run scan stopped. Check deployment configuration and read-only GitHub App access.");
    process.exitCode = 1;
  });
}
