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
  candidate_required: "This review has no commit or document revision attached. Request changes so the author resubmits with one.",
  candidate_repository_required: "This task has several repositories. Choose the one the commit is in.",
  candidate_repository_unbound: "That repository is not bound to this task.",
  candidate_document_invalid: "That revision is not a revision of a document on this task.",
  candidate_echo_mismatch: "The commit or revision you reviewed is no longer the one under review.",
  candidate_echo_required: "Approving needs the exact commit or revision you reviewed.",
};

/** The server's reason in plain words, with the server's own sentence preferred over a generic one. */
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
  return {
    message: serverText ?? (code ? CODE_WORDS[code] : undefined) ?? "The server refused this request.",
    code,
    boundRepositories,
  };
}
