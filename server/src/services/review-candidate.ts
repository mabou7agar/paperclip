import { createHash } from "node:crypto";
import type {
  IssueExecutionPolicy,
  IssueExecutionStage,
  IssueExecutionStagePrincipal,
  IssueExecutionState,
  IssueReviewCandidate,
  IssueReviewCoverageTrust,
  IssueReviewedCandidate,
  IssueStageCoverage,
} from "@paperclipai/shared";
import { conflict, unprocessable } from "../errors.js";

/**
 * R-1 (OSA-673/OSA-826): review validity is bound to the reviewed revision.
 * Pure rules only; the caller resolves repositories and documents from the
 * database and passes a CandidateSubmission in.
 */
export const REVIEW_CANDIDATE_CODES = {
  required: "candidate_required",
  unverifiable: "candidate_unverifiable",
  echoRequired: "candidate_echo_required",
  echoMismatch: "candidate_echo_mismatch",
  frozen: "candidate_frozen",
  submitter: "candidate_submitter_invalid",
  ambiguous: "candidate_ambiguous",
  repositoryUnbound: "candidate_repository_unbound",
  /** Several repositories are bound to the task and the submit named none (OP-F1). */
  repositoryRequired: "candidate_repository_required",
  documentInvalid: "candidate_document_invalid",
  deltaBaseUncovered: "delta_base_uncovered",
  noEligibleReviewer: "no_eligible_reviewer",
  stateChanged: "execution_state_changed",
} as const;

/**
 * The refusals a candidate (or its echo) fixes. R12-3: `no_eligible_reviewer`
 * (no eligible participant) and `execution_state_changed` (a fence conflict)
 * are not about the candidate, so callers that turn candidate refusals into
 * a hint (comment approval, recovery) leave them as they are.
 */
export const CANDIDATE_REFUSAL_CODES: ReadonlySet<unknown> = new Set<string>(Object.values(REVIEW_CANDIDATE_CODES)
  .filter((code) => code !== REVIEW_CANDIDATE_CODES.noEligibleReviewer && code !== REVIEW_CANDIDATE_CODES.stateChanged));

export type CandidateSubmission =
  | {
    kind: "git_commit";
    sha: string;
    repositoryId: string | null;
    verification: "server_captured" | "declared";
    captureRef?: IssueReviewCandidate["captureRef"];
  }
  | { kind: "document_revision"; documentRevisionId: string; verification: "server_verified_document" };

type Actor = { agentId?: string | null; userId?: string | null; runId?: string | null };
type CandidateIdentity = Pick<IssueReviewCandidate, "kind" | "sha" | "repositoryId" | "documentRevisionId">;

const FULL_SHA = /^[a-f0-9]{40}$/;

/**
 * `host/owner/name`, lower-cased host, no scheme, credentials or `.git`; null when not a repository reference.
 * OP-F10: for every https URL `sourceMemoryRepositoryId` accepts, this returns the same id (the `.git`
 * suffix is stripped case-sensitively there too). The owner and name keep their case: path case is
 * host-specific, so two spellings of one repository stay distinct and fail closed (unbound, never covered).
 */
export function canonicalRepositoryId(value: string | null | undefined): string | null {
  const raw = value?.trim();
  if (!raw) return null;
  let host: string;
  let path: string;
  const scp = /^[\w.-]+@([\w.-]+):(.+)$/.exec(raw);
  if (scp) {
    host = scp[1]!;
    path = scp[2]!;
  } else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    let parsed: URL;
    try { parsed = new URL(raw); } catch { return null; }
    if (parsed.search || parsed.hash || !parsed.hostname) return null;
    host = parsed.hostname;
    path = parsed.pathname;
  } else {
    const slash = raw.indexOf("/");
    if (slash <= 0) return null;
    host = raw.slice(0, slash);
    path = raw.slice(slash + 1);
  }
  const name = path.replace(/^\/+|\/+$/g, "").replace(/\.git$/, "");
  if (!/^[\w.-]+\.[\w.-]+$/.test(host) || !/^[\w.-]+\/[\w.-]+$/.test(name)) return null;
  return `${host.toLowerCase()}/${name}`;
}

function principalKey(principal: Pick<IssueExecutionStagePrincipal, "type" | "agentId" | "userId">) {
  return principal.type === "agent" ? `agent:${principal.agentId}` : `user:${principal.userId}`;
}

/**
 * Stages carry no instructions or requirement fields today (synthesis A2), so
 * the key is the stage id, type and participants. Any edit to those uncovers
 * the stage; an edit elsewhere in the policy does not.
 */
export function stagePolicyKey(stage: {
  id: string;
  type: IssueExecutionStage["type"];
  participants: ReadonlyArray<Pick<IssueExecutionStagePrincipal, "type" | "agentId" | "userId">>;
}): string {
  const participants = stage.participants.map(principalKey).sort();
  return createHash("sha256").update(JSON.stringify([stage.id, stage.type, participants])).digest("hex");
}

/** True when the identity can never produce coverage: a commit without a known repository. */
export function candidateUnverifiable(candidate: CandidateIdentity): boolean {
  return candidate.kind === "git_commit" ? !candidate.sha || !candidate.repositoryId : !candidate.documentRevisionId;
}

export function sameCandidateIdentity(left: CandidateIdentity | null | undefined, right: CandidateIdentity | null | undefined) {
  if (!left || !right || left.kind !== right.kind) return false;
  return left.kind === "git_commit"
    ? left.sha === right.sha && left.repositoryId === right.repositoryId
    : left.documentRevisionId === right.documentRevisionId;
}

export function submissionIdentity(submission: CandidateSubmission): CandidateIdentity {
  return submission.kind === "git_commit"
    ? { kind: "git_commit", sha: submission.sha, repositoryId: submission.repositoryId, documentRevisionId: null }
    : { kind: "document_revision", sha: null, repositoryId: null, documentRevisionId: submission.documentRevisionId };
}

/**
 * H2 (SR-834-2): once a cycle has a reassignment (priorAuthors is not empty),
 * a receipt counts only if it is a whole review by none of the cycle's
 * authors. A delta's chain may pass through an author's earlier approval, and
 * the state cannot tell, so no delta counts. A cycle without a reassignment is
 * unchanged.
 */
export function coverageCountsInCycle(coverage: IssueStageCoverage, state: Pick<IssueExecutionState, "returnAssignee" | "priorAuthors">): boolean {
  if (!state.priorAuthors?.length) return true;
  if (coverage.scope.type !== "whole") return false;
  return ![state.returnAssignee, ...state.priorAuthors].some((author) => author && (author.type === "agent"
    ? coverage.actorAgentId === author.agentId : coverage.actorUserId === author.userId));
}

/** The one completion test. Nothing else may decide that a stage is done. */
export function stageCovered(stage: Pick<IssueExecutionStage, "id" | "type" | "participants">, state: IssueExecutionState | null | undefined): boolean {
  const candidate = state?.candidate;
  const coverage = state?.stageCoverage?.[stage.id];
  if (!candidate || !coverage || candidateUnverifiable(candidate)) return false;
  return coverageCountsInCycle(coverage, state) &&
    coverage.disposition === "accepted" &&
    coverage.candidateGeneration === candidate.generation &&
    coverage.candidateKind === candidate.kind &&
    (candidate.kind === "git_commit"
      ? coverage.sha === candidate.sha && coverage.repositoryId === candidate.repositoryId
      : coverage.documentRevisionId === candidate.documentRevisionId) &&
    coverage.stagePolicyKey === stagePolicyKey(stage) &&
    ALLOWED_TRUST.has(coverage.trust);
}

/** CTO ruling Q1: reviewer_attested counts (only with a server-accepted repository, A1). */
const ALLOWED_TRUST = new Set<IssueReviewCoverageTrust>(["server_captured", "server_verified_document", "reviewer_attested"]);
const TRUST_RANK: Record<IssueReviewCoverageTrust, number> = {
  reviewer_attested: 1,
  server_verified_document: 2,
  server_captured: 2,
};

export function coveredStageIds(policy: IssueExecutionPolicy, state: IssueExecutionState | null | undefined): string[] {
  return policy.stages.filter((stage) => stageCovered(stage, state)).map((stage) => stage.id);
}

export function firstUncoveredStage(policy: IssueExecutionPolicy, state: IssueExecutionState | null | undefined) {
  return policy.stages.find((stage) => !stageCovered(stage, state)) ?? null;
}

/** The generation a submission gets: the same identity keeps it, any other identity starts the next one. */
export function candidateGenerationFor(previous: IssueReviewCandidate | null | undefined, submission: CandidateSubmission): number {
  return sameCandidateIdentity(previous, submissionIdentity(submission)) ? previous!.generation : (previous?.generation ?? 0) + 1;
}

/**
 * TL-R1-D4: the capture event and its dedupe key are per candidate generation.
 * A retried or unchanged same-SHA submit is one capture; a later generation at
 * an earlier SHA (SHA1 → SHA2 → SHA1) is a new capture with its own event.
 */
export function captureEventKey(taskId: string, generation: number, sha: string): string {
  return createHash("sha256").update(JSON.stringify([taskId, generation, sha])).digest("hex");
}

/**
 * Resolve the candidate at the submit boundary. The same identity keeps its
 * generation, so all coverage stays; a different identity starts a new
 * generation and moves the old coverage aside as delta bases (A5: only keys
 * covered at the latest generation are overwritten, so a stage that skipped a
 * generation keeps its older base).
 */
export function applyCandidateSubmission(input: {
  previous: IssueExecutionState | null;
  submission: CandidateSubmission;
  actor: Actor;
  now: Date;
}): Pick<IssueExecutionState, "candidate" | "stageCoverage" | "priorCoverage"> & { generationChanged: boolean } {
  const previousCandidate = input.previous?.candidate ?? null;
  const identity = submissionIdentity(input.submission);
  const unchanged = sameCandidateIdentity(previousCandidate, identity);
  const generation = candidateGenerationFor(previousCandidate, input.submission);
  const stronger = !unchanged || input.submission.verification !== "declared";
  const candidate: IssueReviewCandidate = unchanged && !stronger ? previousCandidate! : {
    generation,
    ...identity,
    verification: input.submission.verification,
    captureRef: input.submission.kind === "git_commit" ? input.submission.captureRef ?? null : null,
    setByAgentId: input.actor.agentId ?? null,
    setByUserId: input.actor.agentId ? null : input.actor.userId ?? null,
    setByRunId: input.actor.runId ?? null,
    setAt: input.now.toISOString(),
    // OSA-769 P2: author providers belong to one generation only.
    ...(unchanged && previousCandidate?.authorProviders ? { authorProviders: previousCandidate.authorProviders } : {}),
  };
  if (unchanged) {
    return {
      candidate,
      stageCoverage: input.previous?.stageCoverage ?? {},
      priorCoverage: input.previous?.priorCoverage ?? {},
      generationChanged: false,
    };
  }
  return {
    candidate,
    stageCoverage: {},
    priorCoverage: { ...(input.previous?.priorCoverage ?? {}), ...(input.previous?.stageCoverage ?? {}) },
    generationChanged: true,
  };
}

/** A submission that names a different candidate while a stage is pending. */
export function assertCandidateNotChangedWhilePending(state: IssueExecutionState, submission: CandidateSubmission | null) {
  if (!submission) return;
  const candidate = state.candidate ?? null;
  const identity = submissionIdentity(submission);
  const same = candidate && candidate.kind === identity.kind && (identity.kind === "git_commit"
    ? candidate.sha === identity.sha && (identity.repositoryId === null || candidate.repositoryId === identity.repositoryId)
    : candidate.documentRevisionId === identity.documentRevisionId);
  if (!same) {
    throw unprocessable("The candidate under review cannot change while a review or approval stage is pending. Request changes, then resubmit.", {
      code: REVIEW_CANDIDATE_CODES.frozen,
    });
  }
}

function weakerTrust(left: IssueReviewCoverageTrust, right: IssueReviewCoverageTrust): IssueReviewCoverageTrust {
  return TRUST_RANK[right] < TRUST_RANK[left] ? right : left;
}

function candidateTrust(candidate: IssueReviewCandidate): IssueReviewCoverageTrust {
  if (candidate.verification === "server_captured") return "server_captured";
  if (candidate.verification === "server_verified_document") return "server_verified_document";
  return "reviewer_attested";
}

/**
 * The coverage an approve writes, or a 422 that leaves everything unchanged.
 * A2: an approve with no candidate, or one that can never be covered, is
 * refused, so the reviewer requests changes and the author binds one.
 */
export function buildApprovalCoverage(input: {
  stage: IssueExecutionStage;
  state: IssueExecutionState;
  echo: IssueReviewedCandidate | null | undefined;
  actor: Actor;
  decisionId: string;
  now: Date;
  /** H2/F1: everyone who authored this review cycle; never a delta base's approver. */
  authors?: readonly (IssueExecutionStagePrincipal | null | undefined)[];
}): IssueStageCoverage {
  const candidate = input.state.candidate ?? null;
  if (!candidate) {
    throw unprocessable("This review has no bound candidate. Request changes so the author resubmits with candidateSha or documentRevisionId.", {
      code: REVIEW_CANDIDATE_CODES.required,
    });
  }
  if (candidateUnverifiable(candidate)) {
    throw unprocessable("The candidate under review has no repository the server accepted, so no approval can cover it. Request changes so the author resubmits naming candidateRepository.", {
      // A2/Q5: the same code as no candidate; the reason says why.
      code: REVIEW_CANDIDATE_CODES.required,
      reason: REVIEW_CANDIDATE_CODES.unverifiable,
    });
  }
  const echo = input.echo ?? null;
  const echoRequired = Boolean(input.actor.agentId) || candidate.verification === "declared";
  if (!echo && echoRequired) {
    throw unprocessable("Approving requires reviewedCandidate with the full SHA or document revision you reviewed.", {
      code: REVIEW_CANDIDATE_CODES.echoRequired,
      expected: candidate.kind === "git_commit" ? { sha: candidate.sha } : { documentRevisionId: candidate.documentRevisionId },
    });
  }
  if (echo) {
    const matches = candidate.kind === "git_commit"
      ? echo.sha === candidate.sha && !echo.documentRevisionId
      : echo.documentRevisionId === candidate.documentRevisionId && !echo.sha;
    if (!matches) {
      throw unprocessable("reviewedCandidate does not match the candidate under review.", {
        code: REVIEW_CANDIDATE_CODES.echoMismatch,
        expected: candidate.kind === "git_commit" ? { sha: candidate.sha } : { documentRevisionId: candidate.documentRevisionId },
      });
    }
  }
  const key = stagePolicyKey(input.stage);
  const requestedScope = echo?.scope ?? { type: "whole" as const };
  let trust = candidateTrust(candidate);
  let scope: IssueStageCoverage["scope"] = { type: "whole" };
  if (requestedScope.type === "delta" && input.state.priorAuthors?.length) {
    // SR-834-2: after a reassignment only a whole review counts (coverageCountsInCycle).
    throw unprocessable("This review cycle has a reassignment, so a delta review cannot count. Review the whole candidate instead.", {
      code: REVIEW_CANDIDATE_CODES.deltaBaseUncovered,
      reason: "reassigned_cycle_requires_whole_review",
    });
  }
  if (requestedScope.type === "delta") {
    // Valid by induction: each base was validated when it was written, and
    // its trust already carries the weakest link of its own chain.
    const base = input.state.priorCoverage?.[input.stage.id];
    const valid = candidate.kind === "git_commit" && base && base.disposition === "accepted" &&
      base.candidateKind === "git_commit" && base.sha === requestedScope.baseSha && base.sha !== candidate.sha &&
      base.repositoryId !== null && base.repositoryId === candidate.repositoryId &&
      base.stagePolicyKey === key && base.candidateGeneration < candidate.generation && ALLOWED_TRUST.has(base.trust) &&
      // F1: an author of this cycle never underwrites it.
      !(input.authors ?? []).some((author) => author && (author.type === "agent"
        ? base.actorAgentId === author.agentId : base.actorUserId === author.userId));
    if (!valid) {
      throw unprocessable("A delta review needs this stage's earlier coverage at the base SHA, in the same repository and stage policy. Review the whole candidate instead.", {
        code: REVIEW_CANDIDATE_CODES.deltaBaseUncovered,
      });
    }
    trust = weakerTrust(trust, base.trust);
    scope = { type: "delta", baseSha: requestedScope.baseSha, headSha: candidate.sha!, priorCoverageDecisionId: base.decisionId };
  }
  return {
    candidateGeneration: candidate.generation,
    candidateKind: candidate.kind,
    sha: candidate.sha,
    repositoryId: candidate.repositoryId,
    documentRevisionId: candidate.documentRevisionId,
    trust,
    scope,
    stagePolicyKey: key,
    disposition: "accepted",
    decisionId: input.decisionId,
    actorAgentId: input.actor.agentId ?? null,
    actorUserId: input.actor.agentId ? null : input.actor.userId ?? null,
    runId: input.actor.runId ?? null,
    at: input.now.toISOString(),
  };
}

/** One machine-readable line for the decision body, the durable audit. */
export function coverageReceiptLine(coverage: IssueStageCoverage, route?: { nextStageId: string | null; reason: string | null }) {
  return `Review coverage receipt: ${JSON.stringify({
    generation: coverage.candidateGeneration,
    kind: coverage.candidateKind,
    sha: coverage.sha,
    repositoryId: coverage.repositoryId,
    documentRevisionId: coverage.documentRevisionId,
    trust: coverage.trust,
    scope: coverage.scope,
    stagePolicyKey: coverage.stagePolicyKey,
    ...(route ? { nextStageId: route.nextStageId, route: route.reason } : {}),
  })}`;
}

export type ExecutionFence = {
  issueStatus: string;
  stateStatus: string | null;
  generation: number | null;
  currentStageId: string | null;
  currentParticipant: string | null;
  stagePolicyKey: string | null;
  /** Every stage in policy order: an inserted or edited later stage changes the completion gate. */
  policyKey: string | null;
  /** Changes on every decision, so a reject → same-SHA resubmit cannot restore the old fence. */
  lastDecisionId: string | null;
  /** New on every submit, so a cleared and resubmitted review is a different attempt. */
  reviewAttemptId: string | null;
  /**
   * SR-834-1: the author and the earlier authors of the cycle, in order. A
   * reassignment changes them without a decision, so A→B→A is still stale.
   */
  authorsKey: string | null;
  /** The current-generation approvals by stage, which a reassignment can drop without a decision. */
  coverageKey: string | null;
};

/** The whole required-stage policy, in order. */
export function policyStagesKey(policy: Pick<IssueExecutionPolicy, "stages"> | null): string | null {
  if (!policy) return null;
  return createHash("sha256").update(JSON.stringify(policy.stages.map((stage) => stagePolicyKey(stage)))).digest("hex");
}

/**
 * The values a transition was computed from, recomputed from the locked row
 * before the write (X03). Unconditional: it does not depend on reviewGuard.
 */
export function executionFence(input: {
  status: string;
  state: IssueExecutionState | null;
  policy: IssueExecutionPolicy | null;
}): ExecutionFence {
  const stage = input.policy?.stages.find((candidate) => candidate.id === input.state?.currentStageId) ?? null;
  const participant = input.state?.currentParticipant ?? null;
  return {
    issueStatus: input.status,
    stateStatus: input.state?.status ?? null,
    generation: input.state?.candidate?.generation ?? null,
    currentStageId: input.state?.currentStageId ?? null,
    currentParticipant: participant ? principalKey(participant) : null,
    stagePolicyKey: stage ? stagePolicyKey(stage) : null,
    policyKey: policyStagesKey(input.policy),
    lastDecisionId: input.state?.lastDecisionId ?? null,
    reviewAttemptId: input.state?.reviewAttemptId ?? null,
    authorsKey: input.state ? JSON.stringify([input.state.returnAssignee, ...(input.state.priorAuthors ?? [])]
      .map((principal) => principal ? principalKey(principal) : null)) : null,
    coverageKey: input.state?.stageCoverage ? JSON.stringify(Object.entries(input.state.stageCoverage)
      .map(([stageId, coverage]) => `${stageId}:${coverage.decisionId}`).sort()) : null,
  };
}

export function assertExecutionFence(expected: ExecutionFence, current: ExecutionFence) {
  const changed = (Object.keys(expected) as Array<keyof ExecutionFence>).filter((key) => expected[key] !== current[key]);
  if (changed.length > 0) {
    throw conflict("The review state changed while this request was being applied. Read the task again and retry.", {
      code: REVIEW_CANDIDATE_CODES.stateChanged,
      changed,
    });
  }
}

export function isFullSha(value: string | null | undefined): value is string {
  return typeof value === "string" && FULL_SHA.test(value);
}

/**
 * What a saved review decision records about its review (OSA-1431). Built by
 * the transition from the state it validated, never from request input.
 */
export interface DecisionEvidence {
  /** Null when the state had no candidate (written before R-1): the row then counts as "no evidence". */
  candidate: {
    kind: IssueReviewCandidate["kind"];
    sha: string | null;
    repositoryId: string | null;
    documentRevisionId: string | null;
    generation: number;
    trust: IssueReviewCoverageTrust;
    scopeType: "whole" | "delta";
    scopeBaseSha: string | null;
  } | null;
  reviewAttemptId: string | null;
  stageAttemptId: string | null;
}

function attemptEvidence(state: IssueExecutionState | null | undefined) {
  return { reviewAttemptId: state?.reviewAttemptId ?? null, stageAttemptId: state?.currentStageAttemptId ?? null };
}

/** An approve: the row is a copy of the coverage the same transition writes. */
export function decisionEvidenceFromCoverage(coverage: IssueStageCoverage, state: IssueExecutionState | null | undefined): DecisionEvidence {
  return {
    candidate: {
      kind: coverage.candidateKind,
      sha: coverage.sha,
      repositoryId: coverage.repositoryId,
      documentRevisionId: coverage.documentRevisionId,
      generation: coverage.candidateGeneration,
      trust: coverage.trust,
      scopeType: coverage.scope.type,
      scopeBaseSha: coverage.scope.type === "delta" ? coverage.scope.baseSha : null,
    },
    ...attemptEvidence(state),
  };
}

/** A changes-requested decision covers nothing; it records the candidate that was under review. */
export function decisionEvidenceFromState(state: IssueExecutionState | null | undefined): DecisionEvidence {
  const candidate = state?.candidate ?? null;
  // A candidate the row's CHECK would refuse is recorded as none rather than blocking a rejection.
  const usable = candidate && (candidate.kind === "document_revision"
    ? Boolean(candidate.documentRevisionId) && !candidate.sha
    : isFullSha(candidate.sha) && !candidate.documentRevisionId);
  return {
    candidate: candidate && usable ? {
      kind: candidate.kind,
      sha: candidate.sha,
      repositoryId: candidate.repositoryId,
      documentRevisionId: candidate.documentRevisionId,
      generation: candidate.generation,
      trust: candidateTrust(candidate),
      scopeType: "whole",
      scopeBaseSha: null,
    } : null,
    ...attemptEvidence(state),
  };
}
