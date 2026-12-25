import type { IssueReviewCandidate, IssueReviewedCandidate } from "@paperclipai/shared";

/**
 * R-1 review candidates as the page sends them. The server owns every rule
 * (full SHA, repository binding, document ownership, echo match); this file
 * only shapes the request and turns a refusal into words. Nothing here
 * decides whether a candidate is acceptable.
 */

const FULL_SHA = /^[a-f0-9]{40}$/;

export type SubmitCandidateInput =
  | { kind: "git_commit"; sha: string; repository: string; instructions: string }
  | { kind: "document_revision"; documentRevisionId: string };

export type SubmitCandidateResult =
  | { ok: true; update: Record<string, unknown> }
  | { ok: false; field: "sha" | "documentRevisionId"; message: string };

/** The PATCH body that submits a task for review or approval with a named candidate. */
export function buildReviewSubmitUpdate(input: SubmitCandidateInput): SubmitCandidateResult {
  if (input.kind === "document_revision") {
    const documentRevisionId = input.documentRevisionId.trim();
    if (!documentRevisionId) {
      return { ok: false, field: "documentRevisionId", message: "Choose the document revision to review." };
    }
    return { ok: true, update: { status: "in_review", documentRevisionId } };
  }
  const sha = input.sha.trim().toLowerCase();
  if (!FULL_SHA.test(sha)) {
    return { ok: false, field: "sha", message: "Enter the full 40-character commit SHA." };
  }
  const repository = input.repository.trim();
  const instructions = input.instructions.trim() || `Review commit ${sha}`;
  return {
    ok: true,
    update: {
      status: "in_review",
      reviewRequest: { instructions, candidateSha: sha },
      ...(repository ? { candidateRepository: repository } : {}),
    },
  };
}

/** What an approver echoes back as `reviewedCandidate`; null when the review has no usable candidate. */
export function reviewedCandidateEcho(
  candidate: Pick<IssueReviewCandidate, "kind" | "sha" | "documentRevisionId"> | null | undefined,
): IssueReviewedCandidate | null {
  if (!candidate) return null;
  if (candidate.kind === "git_commit") return candidate.sha ? { sha: candidate.sha } : null;
  return candidate.documentRevisionId ? { documentRevisionId: candidate.documentRevisionId } : null;
}

export interface ReviewRefusal {
  message: string;
  code: string | null;
  /** Repositories the server says are bound to the task; offered when the submit named none of them. */
  boundRepositories: string[];
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

const CODE_WORDS: Record<string, string> = {
  candidate_required: "This review has no commit or document revision attached. Ask the author to resubmit with one.",
  candidate_unverifiable: "A commit is attached, but its repository was not accepted, so it cannot be approved. Ask the author to resubmit and choose the repository.",
  candidate_repository_required: "This task has several repositories. Choose the one the commit is in.",
  candidate_repository_unbound: "That repository is not one of this task's repositories. Check the name, or leave it empty and submit again.",
  candidate_repository_none: "This task has no repository linked, so a commit cannot be reviewed here. Link a repository to the task's project, or submit a document revision instead.",
  candidate_document_invalid: "That revision is not a revision of a document on this task. Choose one from the list.",
  candidate_echo_mismatch: "The commit or revision you reviewed is no longer the one under review. Reload the task and review the current one.",
  candidate_echo_required: "Approving needs the exact commit or revision you reviewed.",
  candidate_frozen: "The commit or revision under review cannot be changed while the review is open. Request changes, then submit the new one.",
  candidate_ambiguous: "More than one commit or revision matches. Name the exact one.",
  execution_state_changed: "The review changed while your request was being applied. Reload the task and try again.",
};

/**
 * The server's reason in plain words. Every code we know gets our wording;
 * the server's own sentence is shown only for a code we do not know.
 * Two codes cover two cases each, so the details pick the wording.
 */
export function describeReviewRefusal(error: unknown): ReviewRefusal {
  const body = record(record(error)?.body);
  const details = record(body?.details);
  const code = typeof details?.code === "string" ? details.code : typeof body?.code === "string" ? body.code : null;
  const serverText = typeof body?.error === "string" && !/^[a-z0-9_]+$/.test(body.error)
    ? body.error
    : error instanceof Error && error.message && !/^Request failed/.test(error.message) ? error.message : null;
  const boundRepositories = Array.isArray(details?.boundRepositories)
    ? details.boundRepositories.filter((value): value is string => typeof value === "string")
    : [];
  let wordsKey = code;
  if (code === "candidate_required" && details?.reason === "candidate_unverifiable") wordsKey = "candidate_unverifiable";
  // Only an explicit empty list means "no repository at all"; a named repository the server rejects carries no list.
  if (code === "candidate_repository_unbound" && Array.isArray(details?.boundRepositories) && boundRepositories.length === 0) wordsKey = "candidate_repository_none";
  return {
    message: (wordsKey ? CODE_WORDS[wordsKey] : undefined) ?? serverText ?? "The server refused this request.",
    code,
    boundRepositories,
  };
}

/** True when the server refused a review submit or approval for a candidate reason the form shows inline. */
export function isReviewCandidateRefusal(error: unknown): boolean {
  const code = describeReviewRefusal(error).code;
  return code !== null && (code in CODE_WORDS);
}
