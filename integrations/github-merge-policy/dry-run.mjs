import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { fetchPullRequest } from "./github.mjs";
import { evaluateMergePolicy, validatePolicy } from "./policy.mjs";

const USAGE = "node integrations/github-merge-policy/dry-run.mjs --policy <file> --repo <owner/repo> --pr <number> [--evidence <file>]";

async function main() {
  const { values } = parseArgs({ options: {
    policy: { type: "string" },
    repo: { type: "string" },
    pr: { type: "string" },
    evidence: { type: "string" },
    help: { type: "boolean" },
  } });
  if (values.help) {
    console.log(USAGE);
    return;
  }
  if (!values.policy || !values.repo || !/^[1-9]\d*$/.test(values.pr ?? "")) throw new Error(USAGE);
  const policy = validatePolicy(JSON.parse(await readFile(values.policy, "utf8")));
  const number = Number(values.pr);
  const repository = values.repo.toLowerCase();
  const pr = policy.mode === "dry_run" && policy.targets.some((target) => target.repository.toLowerCase() === repository)
    ? await fetchPullRequest(repository, number)
    : { repository, number };
  const evidence = values.evidence ? JSON.parse(await readFile(values.evidence, "utf8")) : undefined;
  console.log(JSON.stringify(evaluateMergePolicy(policy, pr, evidence), null, 2));
}

main().catch((error) => {
  console.error(error instanceof SyntaxError ? "Invalid JSON in a policy or evidence file." : error.message);
  process.exitCode = 1;
});
