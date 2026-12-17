import { SHA, isText } from "./policy.mjs";

// Read-only receipt resolvers for the staging approval gate (OSA-783
// synthesis C-2, work item W4). The evaluator never trusts receipt bodies in a
// bundle; it resolves each `<source>:<id>` reference through one of these.
//
// Scope contract (OSA786-D-1). Every source declares `environment` and
// `binds`, the list of BINDING_FIELDS it can read from the real record. A
// resolved receipt has this shape:
//   { source, ref, scope: { companyId, repository, issueId? },
//     tuple: { repository, prNumber, headSha, baseSha, mergeBaseSha, treeSha },
//     runId, environment, ...source-specific fields }
// A field the source cannot bind is null and is never filled in from
// configuration. A receipt counts only from a source that binds every field,
// and only when every field is present; otherwise it refuses with
// `receipt_unverifiable`. `bindsBase` stays the U-3 switch. As of 2026-12-13
// no real source binds the full tuple, so against real sources every receipt
// refuses. Each source's capability is recorded in STAGING-APPROVAL.md.

export const BINDING_FIELDS = [
  "companyId", "repository", "prNumber", "headSha", "baseSha", "mergeBaseSha", "treeSha", "environment", "runId",
];
const FIELD_FORMS = {
  companyId: isText,
  repository: isText,
  prNumber: (value) => Number.isSafeInteger(value) && value > 0,
  headSha: (value) => SHA.test(value ?? ""),
  baseSha: (value) => SHA.test(value ?? ""),
  mergeBaseSha: (value) => SHA.test(value ?? ""),
  treeSha: (value) => SHA.test(value ?? ""),
  environment: isText,
  runId: isText,
};

// The flat binding a receipt claims. The repository is read from the tuple;
// a scope repository that disagrees with it is a mismatch.
export function receiptBinding(receipt) {
  const { repository, prNumber, headSha, baseSha, mergeBaseSha, treeSha } = receipt?.tuple ?? {};
  return {
    companyId: receipt?.scope?.companyId ?? null, repository: repository ?? null, prNumber: prNumber ?? null,
    headSha: headSha ?? null, baseSha: baseSha ?? null, mergeBaseSha: mergeBaseSha ?? null, treeSha: treeSha ?? null,
    environment: receipt?.environment ?? null, runId: receipt?.runId ?? null,
  };
}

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
// against, so it is not used as base binding. A check run belongs to no
// Paperclip company, and `pull_requests[]` can list several pull requests or
// none, so neither the company nor the pull request number is bound.
export function githubChecksSource({ repository, request }) {
  return {
    name: "github_checks",
    bindsBase: false,
    environment: "ci",
    binds: ["repository", "headSha", "environment", "runId"],
    async resolve(id) {
      if (!/^\d{1,20}$/.test(id)) return null;
      const run = await request(["api", "--method", "GET", `repos/${repository}/check-runs/${id}`]);
      if (!run || String(run.id) !== id) return null;
      return {
        source: "github_checks",
        ref: `github_checks:${id}`,
        scope: { companyId: null, repository: repository.toLowerCase() },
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

// Paperclip review receipts (OSA786-D-2). The reference names a native stage
// decision, `paperclip_review:<issueId>:<decisionId>`, never a stage or a run
// chosen by the bundle author. The decision record (`issue_execution_decisions`)
// gives the stage, actor, outcome and the run that created it, and the
// reviewer's provider comes from that run only. `readDecision(issueId, id)`
// returns that stored row; this base has no read route for it, so it is an
// injected contract with no production wiring. `getJson(path)` performs a GET
// against the Paperclip API. Neither record holds a git SHA or a pull request,
// so `candidateSha` and the tuple stay null and every review from this source
// refuses until a stage decision records the candidate it accepted.
export function paperclipReviewSource({ companyId, getJson, readDecision }) {
  return {
    name: "paperclip_review",
    bindsBase: false,
    environment: "paperclip",
    binds: ["companyId", "environment", "runId"],
    async resolve(id) {
      const parts = id.split(":");
      const [issueId, decisionId] = parts;
      if (parts.length !== 2 || !issueId || !decisionId || typeof readDecision !== "function") return null;
      const [issue, runs, decision] = await Promise.all([
        getJson(`/api/issues/${issueId}`), getJson(`/api/issues/${issueId}/runs`), readDecision(issueId, decisionId),
      ]);
      if (!issue || issue.id !== issueId || issue.companyId !== companyId || !decision || decision.id !== decisionId
          || decision.issueId !== issueId || decision.companyId !== companyId || !decision.createdByRunId) {
        return null;
      }
      const stage = issue.executionPolicy?.stages?.find((entry) => entry?.id === decision.stageId);
      const run = Array.isArray(runs) ? runs.find((entry) => entry?.runId === decision.createdByRunId) : null;
      if (!stage || !run) return null;
      // An approval whose stage is no longer completed (changes were requested
      // or the stage was reset since) has been invalidated.
      const current = issue.executionState?.completedStageIds?.includes(decision.stageId) === true;
      const outcome = decision.outcome === "approved" ? (current ? "accepted" : "invalidated") : decision.outcome;
      return {
        source: "paperclip_review",
        ref: `paperclip_review:${id}`,
        scope: { companyId: issue.companyId, repository: null, issueId: issue.id },
        tuple: emptyTuple(null),
        runId: run.runId,
        environment: "paperclip",
        kind: "review",
        stage: decision.stageId,
        decision: {
          id: decision.id, stageId: decision.stageId, outcome, actorId: decision.actorAgentId ?? null,
          runId: decision.createdByRunId, candidateSha: null,
        },
        // Run records list the adapter (for example claude_local); an adapter
        // name does not prove the model provider, so only usage is read.
        run: { id: run.runId, agentId: run.agentId ?? null, provider: run.usageJson?.provider ?? null },
        adapterType: run.adapterType ?? null,
      };
    },
  };
}

// Buildfarm/Ubuntu runner job status. `readJob(jobId)` wraps the read-only
// `runner-job-status` operation. A job is bound to a submitted packet hash,
// not to a git tuple, so this source binds neither head nor base, nor the
// repository or pull request.
export function runnerJobSource({ companyId, readJob }) {
  return {
    name: "runner_job",
    bindsBase: false,
    environment: "buildfarm",
    binds: ["companyId", "environment", "runId"],
    async resolve(id) {
      if (!/^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i.test(id)) return null;
      const job = await readJob(id);
      if (!job || job.id !== id) return null;
      return {
        source: "runner_job",
        ref: `runner_job:${id}`,
        scope: { companyId: job.companyId ?? null, repository: null, issueId: job.taskId ?? null },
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

// A source counts only when it binds base (U-3) and declares every binding
// field. A field it does not declare is one it cannot bind, so it refuses.
export function bindsFullScope(source) {
  return source?.bindsBase === true && FIELD_FORMS.environment(source.environment)
    && Array.isArray(source.binds) && BINDING_FIELDS.every((field) => source.binds.includes(field));
}

// Resolves one reference through the configured sources. An unknown source, a
// source without the full scope contract, a read failure, a missing or
// malformed binding field, or a company, repository, task or environment
// outside scope refuses with `receipt_unverifiable`. A receipt whose scope and
// tuple name different repositories refuses with `receipt_tuple_mismatch`. The
// candidate tuple itself is compared by the evaluator.
export async function resolveReceipt(sources, ref, scope) {
  const parsed = parseRef(ref);
  const source = parsed && Object.hasOwn(sources ?? {}, parsed.source) ? sources[parsed.source] : null;
  if (!source || !bindsFullScope(source) || typeof source.resolve !== "function") {
    return { reason: "receipt_unverifiable" };
  }
  let receipt;
  try {
    receipt = await source.resolve(parsed.id);
  } catch {
    return { reason: "receipt_unverifiable" };
  }
  if (!receipt || receipt.ref !== ref || receipt.source !== parsed.source) return { reason: "receipt_unverifiable" };
  const binding = receiptBinding(receipt);
  if (!BINDING_FIELDS.every((field) => FIELD_FORMS[field](binding[field]))) return { reason: "receipt_unverifiable" };
  if (binding.companyId !== scope.companyId || receipt.scope?.repository !== scope.repository
      || binding.environment !== source.environment
      || (receipt.scope?.issueId !== undefined && !scope.issueIds.includes(receipt.scope.issueId))) {
    return { reason: "receipt_unverifiable" };
  }
  if (binding.repository !== receipt.scope.repository) return { reason: "receipt_tuple_mismatch" };
  return { receipt };
}
