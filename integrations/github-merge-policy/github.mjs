import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { PLAIN_DOCUMENT_EXTENSION } from "./policy.mjs";

const run = promisify(execFile);
const VIEW_FIELDS = [
  "number", "state", "isDraft", "baseRefName", "headRefOid",
  "mergeStateStatus", "reviewDecision", "statusCheckRollup", "changedFiles",
].join(",");
const FUNCTIONAL_RULES_OUTSIDE_ROLLUP = new Set([
  "code_scanning", "merge_queue", "required_deployments", "workflows",
]);
const FILES_PER_PAGE = 100;
const MAX_PR_FILES = 3000;
// Keep repository contents out of process output except the bounded text
// patches required for low-risk document qualification.
const PR_FILE_FIELDS = String.raw`map(
  {filename, status, additions, deletions, sha, hasTextPatch: (.patch | type == "string")}
  + (if has("previous_filename") then {previous_filename} else {} end)
  + (if (.filename | test("\\.(md|txt)$"; "i"))
      and (.patch | type == "string" and length <= 32768)
    then {patch} else {} end)
)`;
const THREAD_QUERY = `
  query($owner: String!, $repo: String!, $number: Int!, $endCursor: String) {
    repository(owner: $owner, name: $repo) {
      pullRequest(number: $number) {
        reviewThreads(first: 100, after: $endCursor) {
          nodes { isResolved }
          pageInfo { hasNextPage endCursor }
        }
      }
    }
  }
`;

export async function gh(args, token) {
  try {
    const command = args[0] === "api" ? [...args, "--hostname", "github.com"] : args;
    const { stdout } = await run("gh", command, {
      timeout: 30_000, maxBuffer: 12 * 1024 * 1024,
      ...(token === undefined ? {} : { env: { ...process.env, GH_TOKEN: token } }),
    });
    return JSON.parse(stdout);
  } catch {
    // CLI errors can contain provider or credential details.
    throw new Error("GitHub read failed. Check repository access and GitHub CLI authentication.");
  }
}

function checkStatus(check) {
  if (check?.__typename === "CheckRun" && check.status === "COMPLETED") {
    return { name: check.name, conclusion: check.conclusion?.toLowerCase() };
  }
  if (check?.__typename === "StatusContext") return { name: check.context, conclusion: check.state?.toLowerCase() };
  return { name: check?.name, conclusion: "pending_or_unknown" };
}

function requiredChecks(branch, rulePages) {
  if (!Array.isArray(rulePages) || !rulePages.every(Array.isArray)) return null;
  const classic = branch?.protection?.required_status_checks;
  if (branch?.protected !== false && !Array.isArray(classic?.contexts)) return null;
  const requirements = (classic?.contexts ?? []).map((context) => ({ context }));
  if (Array.isArray(classic?.checks)) requirements.push(...classic.checks);
  for (const rule of rulePages.flat()) {
    if (FUNCTIONAL_RULES_OUTSIDE_ROLLUP.has(rule.type)) return null;
    if (rule.type !== "required_status_checks") continue;
    const contexts = rule.parameters?.required_status_checks;
    if (!Array.isArray(contexts)) return null;
    requirements.push(...contexts);
  }
  const byName = new Map();
  for (const item of requirements) {
    if (typeof item?.context !== "string" || !item.context) return null;
    const appId = item.app_id ?? item.integration_id;
    const appPinned = appId != null && appId !== -1;
    byName.set(item.context, Boolean(byName.get(item.context) || appPinned));
  }
  return [...byName].map(([name, appPinned]) => ({ name, appPinned }));
}

function readThreads(pages) {
  if (!Array.isArray(pages) || pages.length === 0) return null;
  const threads = pages.map((page) => page?.data?.repository?.pullRequest?.reviewThreads);
  if (threads.some((thread) => !Array.isArray(thread?.nodes))
      || threads.at(-1).pageInfo?.hasNextPage !== false) return null;
  return threads.some((thread) => thread.nodes.some((node) => node?.isResolved !== true));
}

function safeDocumentPatch(file) {
  if (typeof file.patch !== "string") return false;
  // File API patches omit the file headers. Check the counts so an incomplete
  // patch never counts as an inspected document change.
  const lines = file.patch.split("\n");
  const additions = lines.filter((line) => line.startsWith("+"));
  const deletions = lines.filter((line) => line.startsWith("-"));
  return additions.length === file.additions && deletions.length === file.deletions
    && additions.every((line) =>
      !/[<>{}]|^\+\s*(?:import|export)\b|^\+\s*---\s*$|\b(?:javascript|vbscript|data):|&(?:#|colon;)/i.test(line));
}

function treeEntries(response) {
  return response?.truncated === false && Array.isArray(response.tree)
    ? new Map(response.tree.map((entry) => [entry.path, entry]))
    : null;
}

function regularFile(entry) {
  return entry?.type === "blob" && entry.mode === "100644";
}

function safeDocumentModes(file, base, head) {
  if (!base || !head) return false;
  const previous = base.get(file.previous_filename ?? file.filename);
  const current = head.get(file.filename);
  if (file.status === "added") return !previous && regularFile(current);
  if (file.status === "removed") return regularFile(previous) && !current;
  return regularFile(previous) && regularFile(current);
}

async function pullRequestFiles(repository, number, changedFiles, request) {
  if (!Number.isSafeInteger(changedFiles) || changedFiles < 1) return [];
  const entries = [];
  const pageCount = Math.ceil(Math.min(changedFiles, MAX_PR_FILES) / FILES_PER_PAGE);
  for (let page = 1; page <= pageCount; page++) {
    const files = await request(["api", "--method", "GET",
      `repos/${repository}/pulls/${number}/files?per_page=${FILES_PER_PAGE}&page=${page}`, "--jq", PR_FILE_FIELDS]);
    if (!Array.isArray(files) || files.length > FILES_PER_PAGE
        || files.some((entry) => typeof entry?.filename !== "string")) {
      throw new Error("The changed file list was unavailable.");
    }
    entries.push(...files);
    if (files.length < FILES_PER_PAGE) break;
  }
  return entries;
}

export async function fetchPullRequest(repository, number, request = gh) {
  if (!/^[a-z\d][a-z\d-]*\/[a-z\d_.-]+$/i.test(repository)
      || !Number.isSafeInteger(number) || number < 1) {
    throw new Error("Use a GitHub owner/repository and a positive pull request number.");
  }
  const [owner, repo] = repository.split("/");
  let restOnly = false;
  const view = async () => {
    if (!restOnly) {
      try {
        return await request(["pr", "view", String(number), "--repo", `github.com/${repository}`, "--json", VIEW_FIELDS]);
      } catch {
        // An installation can read the PR yet be denied GraphQL fields from a fork.
        restOnly = true;
      }
    }
    const pr = await request(["api", "--method", "GET", `repos/${repository}/pulls/${number}`]);
    return {
      number: pr.number,
      state: pr.state?.toUpperCase(),
      isDraft: pr.draft,
      baseRefName: pr.base?.ref,
      headRefOid: pr.head?.sha,
      changedFiles: pr.changed_files,
    };
  };
  const head = await view();
  const baseRef = () => request(["api", "--method", "GET",
    `repos/${repository}/branches/${encodeURIComponent(head.baseRefName)}`]);
  const base = await baseRef();
  const [entries, threadPages, rulePages] = await Promise.all([
    pullRequestFiles(repository, number, head.changedFiles, request),
    restOnly ? null : request(["api", "graphql", "--paginate", "--slurp", "-f", `query=${THREAD_QUERY}`,
      "-f", `owner=${owner}`, "-f", `repo=${repo}`, "-F", `number=${number}`]).catch(() => null),
    request(["api", "--method", "GET", `repos/${repository}/rules/branches/${encodeURIComponent(head.baseRefName)}?per_page=100`,
      "--paginate", "--slurp"]).catch(() => null),
  ]);
  // Fetch trees only for document-only candidates. Trees reveal symlinks,
  // executable files, and submodules, where the PR file patch cannot.
  const tree = (revision) => /^[a-f\d]{40}$/.test(revision)
    ? request(["api", "--method", "GET", `repos/${repository}/git/trees/${revision}?recursive=1`]).catch(() => null)
    : null;
  const [baseTree, headTree] = entries.length > 0 && entries.every((file) =>
    PLAIN_DOCUMENT_EXTENSION.test(file.filename) && (!file.previous_filename || PLAIN_DOCUMENT_EXTENSION.test(file.previous_filename)))
    ? (await Promise.all([tree(base?.commit?.sha), tree(head.headRefOid)])).map(treeEntries)
    : [];
  const [latest, branch] = await Promise.all([
    view(),
    baseRef(),
  ]);
  const files = entries.map((file) => ({
    path: file.filename,
    status: file.status,
    blobSha: file.sha,
    binary: file.hasTextPatch === true || typeof file.patch === "string" ? false : undefined,
    ...(file.previous_filename !== undefined ? { previousPath: file.previous_filename } : {}),
    documentPatchSafe: safeDocumentModes(file, baseTree, headTree) && safeDocumentPatch(file),
  }));
  // A mismatch may mean pagination ran during a force-push or the base moved.
  const sameRevision = head.headRefOid === latest.headRefOid && typeof base?.commit?.sha === "string"
    && base.commit.sha === branch?.commit?.sha && head.baseRefName === latest.baseRefName;
  const filesComplete = sameRevision && latest.number === number
    && entries.length === latest.changedFiles && new Set(files.map((file) => file.path)).size === entries.length
    && entries.every((file) => ["added", "modified", "removed", "renamed"].includes(file.status)
      && (file.status !== "renamed" || typeof file.previous_filename === "string"));
  return {
    repository: repository.toLowerCase(),
    number,
    state: latest.state,
    draft: latest.isDraft,
    baseRef: latest.baseRefName,
    baseSha: branch?.commit?.sha,
    headSha: latest.headRefOid,
    mergeState: latest.mergeStateStatus,
    reviewDecision: latest.reviewDecision,
    githubChecks: Array.isArray(latest.statusCheckRollup) && latest.statusCheckRollup.length < 100
      ? latest.statusCheckRollup.map(checkStatus)
      : null,
    requiredGithubChecks: requiredChecks(branch, rulePages),
    hasUnresolvedThreads: readThreads(threadPages),
    files,
    filesComplete,
  };
}
