// Read-only receipt resolvers for the staging approval gate (OSA-783
// synthesis C-2, work item W4). The evaluator never trusts receipt bodies in a
// bundle; it resolves each `<source>:<id>` reference through one of these.
//
// Every source declares `bindsBase`. A source that cannot attest the base SHA
// of the revision it observed is excluded by the evaluator (U-3). The
// capability of each real source, with sanitized samples, is recorded in
// STAGING-APPROVAL.md. As of 2026-12-13 none of the three sources binds base,
// so against real sources every receipt refuses with `receipt_unverifiable`.
//
// A resolved receipt has this shape:
//   { source, ref, scope: { companyId, repository, issueId? },
//     tuple: { repository, prNumber, headSha, baseSha, mergeBaseSha, treeSha },
//     runId, environment, ...source-specific fields }
// Fields a source cannot attest are null.

const ID = /^[A-Za-z\d][A-Za-z\d_.:-]{0,127}$/;

export function parseRef(ref) {
  if (typeof ref !== "string") return null;
  const index = ref.indexOf(":");
  if (index < 1) return null;
  const source = ref.slice(0, index);
  const id = ref.slice(index + 1);
  return ID.test(id) ? { source, id } : null;
}

function emptyTuple(repository) {
  return { repository, prNumber: null, headSha: null, baseSha: null, mergeBaseSha: null, treeSha: null };
}

// GitHub check runs through the read-only App. `request` is a GET-only
// function such as the `gh` wrapper in github.mjs. A check run attests its
// repository, head SHA and conclusion. Its `pull_requests[].base.sha` is the
// pull request's stored base, which can be older than the base CI merged
// against, so it is not used as base binding.
export function githubChecksSource({ repository, request }) {
  return {
    name: "github_checks",
    bindsBase: false,
    async resolve(id) {
      if (!/^\d{1,20}$/.test(id)) return null;
      const run = await request(["api", "--method", "GET", `repos/${repository}/check-runs/${id}`]);
      if (!run || String(run.id) !== id) return null;
      return {
        source: "github_checks",
        ref: `github_checks:${id}`,
        scope: { repository: repository.toLowerCase() },
        tuple: { ...emptyTuple(repository.toLowerCase()), headSha: run.head_sha ?? null },
        runId: String(run.id),
        environment: "ci",
        name: run.name,
        conclusion: run.status === "completed" ? run.conclusion : "pending",
        app: run.app?.slug ?? null,
      };
    },
  };
}

// Paperclip review-stage records and run receipts. `getJson(path)` performs a
// GET against the Paperclip API. Stage state records the decision outcome and
// participant, and the run record gives the actual provider, but neither
// records a git SHA, so this source binds neither head nor base.
export function paperclipReviewSource({ companyId, getJson }) {
  return {
    name: "paperclip_review",
    bindsBase: false,
    async resolve(id) {
      const [issueId, stageId, runId] = id.split(":");
      if (!issueId || !stageId || !runId) return null;
      const [issue, runs] = await Promise.all([getJson(`/api/issues/${issueId}`), getJson(`/api/issues/${issueId}/runs`)]);
      const run = Array.isArray(runs) ? runs.find((entry) => entry?.runId === runId) : null;
      const stage = issue?.executionPolicy?.stages?.find((entry) => entry?.id === stageId);
      if (!issue || issue.companyId !== companyId || !stage || !run) return null;
      const completed = issue.executionState?.completedStageIds?.includes(stageId) === true;
      return {
        source: "paperclip_review",
        ref: `paperclip_review:${id}`,
        scope: { companyId: issue.companyId, issueId: issue.id },
        tuple: emptyTuple(null),
        runId,
        environment: "paperclip",
        stage: stageId,
        outcome: completed ? "accepted" : "not_accepted",
        actorId: run.agentId ?? null,
        // Run records list the adapter (for example claude_local), not a
        // provider field; an adapter name does not prove the model provider.
        provider: run.usageJson?.provider ?? null,
        adapterType: run.adapterType ?? null,
      };
    },
  };
}

// Buildfarm/Ubuntu runner job status. `readJob(jobId)` wraps the read-only
// `runner-job-status` operation. A job is bound to a submitted packet hash,
// not to a git tuple, so this source binds neither head nor base.
export function runnerJobSource({ companyId, readJob }) {
  return {
    name: "runner_job",
    bindsBase: false,
    async resolve(id) {
      if (!/^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i.test(id)) return null;
      const job = await readJob(id);
      if (!job || job.id !== id) return null;
      return {
        source: "runner_job",
        ref: `runner_job:${id}`,
        scope: { companyId: job.companyId ?? null, issueId: job.taskId ?? null },
        tuple: emptyTuple(null),
        runId: id,
        environment: "buildfarm",
        status: job.status ?? null,
        packetSha256: job.packetSha256 ?? null,
        companyMatches: job.companyId === companyId,
      };
    },
  };
}

// Resolves one reference through the configured sources. Any unknown source,
// read failure, unbound base or scope mismatch returns a refusal reason.
export async function resolveReceipt(sources, ref, scope) {
  const parsed = parseRef(ref);
  const source = parsed && Object.hasOwn(sources ?? {}, parsed.source) ? sources[parsed.source] : null;
  if (!source || source.bindsBase !== true || typeof source.resolve !== "function") {
    return { reason: "receipt_unverifiable" };
  }
  let receipt;
  try {
    receipt = await source.resolve(parsed.id);
  } catch {
    return { reason: "receipt_unverifiable" };
  }
  if (!receipt || receipt.ref !== ref || receipt.source !== parsed.source
      || receipt.scope?.companyId !== scope.companyId
      || receipt.scope?.repository !== scope.repository
      || (receipt.scope?.issueId !== undefined && !scope.issueIds.includes(receipt.scope.issueId))) {
    return { reason: "receipt_unverifiable" };
  }
  return { receipt };
}
