import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);
const VIEW_FIELDS = [
  "number", "state", "isDraft", "baseRefName", "headRefOid",
  "mergeStateStatus", "reviewDecision", "statusCheckRollup", "changedFiles",
].join(",");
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

async function gh(args) {
  try {
    const { stdout } = await run("gh", args, { timeout: 30_000, maxBuffer: 12 * 1024 * 1024 });
    return JSON.parse(stdout);
  } catch {
    // CLI errors can contain provider or credential details.
    throw new Error("GitHub read failed. Check repository access and GitHub CLI authentication.");
  }
}

function checkConclusion(check) {
  if (check?.__typename === "CheckRun" && check.status === "COMPLETED") {
    return check.conclusion?.toLowerCase();
  }
  if (check?.__typename === "StatusContext") return check.state?.toLowerCase();
  return "pending_or_unknown";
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
    && additions.every((line) => !/[<>{}]|^\+\s*(?:import|export)\b|^\+\s*---\s*$/i.test(line));
}

export async function fetchPullRequest(repository, number, request = gh) {
  if (!/^[a-z\d][a-z\d-]*\/[a-z\d_.-]+$/i.test(repository)
      || !Number.isSafeInteger(number) || number < 1) {
    throw new Error("Use a GitHub owner/repository and a positive pull request number.");
  }
  const [owner, repo] = repository.split("/");
  const view = () => request(["pr", "view", String(number), "--repo", repository, "--json", VIEW_FIELDS]);
  const head = await view();
  const baseRef = () => request(["api", "--method", "GET",
    `repos/${repository}/git/ref/heads/${encodeURIComponent(head.baseRefName)}`]);
  const base = await baseRef();
  const [pages, threadPages] = await Promise.all([
    request(["api", "--method", "GET", `repos/${repository}/pulls/${number}/files?per_page=100`, "--paginate", "--slurp"]),
    request(["api", "graphql", "--paginate", "--slurp", "-f", `query=${THREAD_QUERY}`,
      "-f", `owner=${owner}`, "-f", `repo=${repo}`, "-F", `number=${number}`]),
  ]);
  const [latest, branch] = await Promise.all([
    view(),
    baseRef(),
  ]);
  const entries = Array.isArray(pages) && pages.every(Array.isArray) ? pages.flat() : [];
  const files = entries.map((file) => ({
    path: file.filename,
    ...(file.previous_filename !== undefined ? { previousPath: file.previous_filename } : {}),
    documentPatchSafe: safeDocumentPatch(file),
  }));
  // A mismatch may mean pagination ran during a force-push or the base moved.
  const sameRevision = head.headRefOid === latest.headRefOid && typeof base?.object?.sha === "string"
    && base.object.sha === branch?.object?.sha && head.baseRefName === latest.baseRefName;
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
    baseSha: branch?.object?.sha,
    headSha: latest.headRefOid,
    mergeState: latest.mergeStateStatus,
    reviewDecision: latest.reviewDecision,
    githubChecks: Array.isArray(latest.statusCheckRollup) && latest.statusCheckRollup.length < 100
      ? latest.statusCheckRollup.map(checkConclusion)
      : null,
    hasUnresolvedThreads: readThreads(threadPages),
    files,
    filesComplete,
  };
}
