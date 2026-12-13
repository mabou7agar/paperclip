import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { authorizeOrganizationApp } from "./github-app.mjs";
import { gh } from "./github.mjs";
import { validatePolicy } from "./policy.mjs";
import { loadEvidence, scanRepositoryPullRequests } from "./scan.mjs";

const MAX_CONCURRENT_REPOSITORIES = 3;

export async function scanOrganization(policy, organization, installation, {
  read = gh, evidence = async () => undefined,
} = {}) {
  if (policy.mode !== "dry_run") throw new Error("Scan requires a dry-run policy.");
  let next = 0;
  const repositories = [];
  async function scanRepository(repository) {
    let token;
    try {
      token = await installation.authorize(repository);
      return await scanRepositoryPullRequests(policy, repository, {
        read: (args) => read(args, token),
        evidence: (number) => evidence(repository, number),
        requireConfiguredTarget: false,
      });
    } catch {
      return { repository, partial: true, reasons: ["github_repository_read_unavailable"], results: [] };
    } finally {
      if (token) await installation.revoke(token);
    }
  }
  await Promise.all(Array.from({ length: Math.min(installation.repositories.length, MAX_CONCURRENT_REPOSITORIES) },
    async () => {
      while (next < installation.repositories.length) {
        const index = next++;
        repositories[index] = await scanRepository(installation.repositories[index]);
      }
    }));
  const installed = new Set(installation.repositories);
  const unavailableTargets = policy.targets
    .filter(({ repository }) => !installed.has(repository.toLowerCase()))
    .map(({ repository, baseRef }) => ({ repository, baseRef }));
  return {
    mode: "dry_run",
    organization,
    checkedAt: new Date().toISOString(),
    partial: unavailableTargets.length > 0 || repositories.some((entry) => entry.partial),
    unavailableTargets,
    repositories,
  };
}

export async function runOrganizationScan(args, { authorize = authorizeOrganizationApp } = {}) {
  const { values } = parseArgs({ args, options: {
    organization: { type: "string" }, policy: { type: "string" },
    "app-id": { type: "string" }, "installation-id": { type: "string" },
    "private-key": { type: "string" }, "evidence-dir": { type: "string" },
  } });
  const policy = validatePolicy(JSON.parse(await readFile(values.policy, "utf8")));
  if (policy.mode !== "dry_run") throw new Error("Scan requires a dry-run policy.");
  const installation = await authorize({
    organization: values.organization,
    appId: values["app-id"], installationId: values["installation-id"],
    key: values["private-key"] === "-" ? readFileSync(0) : await readFile(values["private-key"]),
  });
  const report = await scanOrganization(policy, values.organization.toLowerCase(), installation, {
    evidence: (repository, number) =>
      loadEvidence(values["evidence-dir"] && join(values["evidence-dir"], repository), number),
  });
  return { report, exitCode: report.partial ? 2 : 0 };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runOrganizationScan(process.argv.slice(2)).then(({ report, exitCode }) => {
    console.log(JSON.stringify(report, null, 2));
    process.exitCode = exitCode;
  }).catch(() => {
    console.error("Organization dry run stopped. Check deployment configuration and read-only GitHub App access.");
    process.exitCode = 1;
  });
}
