import { and, desc, eq, sql } from "drizzle-orm";
import { issueExecutionDecisions, type Db } from "@paperclipai/db";
import type { IssueExecutionDecisionRecord, IssueExecutionState, IssueReviewCoverageTrust } from "@paperclipai/shared";
import { conflict } from "../errors.js";
import { REVIEW_CANDIDATE_CODES, type DecisionEvidence } from "./review-candidate.js";

/** Partial unique index: one saved decision consumes one stage attempt. */
export const EXECUTION_DECISION_STAGE_ATTEMPT_UNIQUE = "issue_execution_decisions_stage_attempt_uq";

type DecisionTx = Pick<Db, "insert" | "select">;

export interface ExecutionDecisionInsert {
  id: string;
  companyId: string;
  issueId: string;
  stageId: string;
  stageType: string;
  outcome: string;
  body: string;
  evidence: DecisionEvidence;
  actorAgentId: string | null;
  actorUserId: string | null;
  createdByRunId: string | null;
}

function isStageAttemptConflict(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (typeof current === "object" && current !== null && !seen.has(current)) {
    seen.add(current);
    const maybe = current as { code?: string; constraint?: string; constraint_name?: string; cause?: unknown };
    if (maybe.code === "23505" && (maybe.constraint ?? maybe.constraint_name) === EXECUTION_DECISION_STAGE_ATTEMPT_UNIQUE) return true;
    current = maybe.cause;
  }
  return false;
}

/** An approve's row must equal the coverage written in the same patch. A disagreement is a bug: throw and roll back. */
function assertRowMatchesCoverage(input: ExecutionDecisionInsert, nextState: IssueExecutionState | null | undefined) {
  const coverage = nextState?.stageCoverage?.[input.stageId];
  const candidate = input.evidence.candidate;
  const agrees = Boolean(coverage && candidate &&
    coverage.decisionId === input.id &&
    coverage.candidateKind === candidate.kind &&
    coverage.sha === candidate.sha &&
    coverage.repositoryId === candidate.repositoryId &&
    coverage.documentRevisionId === candidate.documentRevisionId &&
    coverage.candidateGeneration === candidate.generation &&
    coverage.trust === candidate.trust &&
    coverage.scope.type === candidate.scopeType &&
    (coverage.scope.type === "delta" ? coverage.scope.baseSha : null) === candidate.scopeBaseSha);
  if (!agrees) {
    throw new Error(`Execution decision ${input.id} does not match the stage coverage written with it`);
  }
}

/**
 * The one place a review decision row is written (OSA-1431). The candidate,
 * attempt ids and round come from the transition's own validated state, never
 * from a request.
 *
 * Call it only after the issue row lock is held: the round is computed from
 * the decision table and the unique index is the backstop, not the lock.
 * `nextState` is the executionState the same transaction writes.
 */
export async function insertExecutionDecision(
  tx: DecisionTx,
  input: ExecutionDecisionInsert,
  nextState: IssueExecutionState | null | undefined,
): Promise<void> {
  if (input.outcome === "approved") assertRowMatchesCoverage(input, nextState);
  const { candidate, reviewAttemptId, stageAttemptId } = input.evidence;

  // review_round: a resubmit (new review attempt) is the next round of its stage; every decision
  // saved under one attempt shares it. Derived from rows that no reset deletes, so it never recycles.
  let reviewRound: number | null = null;
  if (reviewAttemptId) {
    const stageRows = and(eq(issueExecutionDecisions.issueId, input.issueId), eq(issueExecutionDecisions.stageId, input.stageId));
    const [same] = await tx.select({ round: sql<number | null>`max(${issueExecutionDecisions.reviewRound})` })
      .from(issueExecutionDecisions)
      .where(and(stageRows, eq(issueExecutionDecisions.reviewAttemptId, reviewAttemptId)));
    if (same?.round != null) {
      reviewRound = Number(same.round);
    } else {
      const [latest] = await tx.select({ round: sql<number | null>`max(${issueExecutionDecisions.reviewRound})` })
        .from(issueExecutionDecisions).where(stageRows);
      reviewRound = Number(latest?.round ?? 0) + 1;
    }
  }

  try {
    await tx.insert(issueExecutionDecisions).values({
      id: input.id,
      companyId: input.companyId,
      issueId: input.issueId,
      stageId: input.stageId,
      stageType: input.stageType,
      actorAgentId: input.actorAgentId,
      actorUserId: input.actorUserId,
      outcome: input.outcome,
      body: input.body,
      createdByRunId: input.createdByRunId,
      candidateKind: candidate?.kind ?? null,
      candidateSha: candidate?.sha ?? null,
      candidateRepositoryId: candidate?.repositoryId ?? null,
      candidateDocumentRevisionId: candidate?.documentRevisionId ?? null,
      candidateGeneration: candidate?.generation ?? null,
      candidateTrust: candidate?.trust ?? null,
      scopeType: candidate?.scopeType ?? null,
      scopeBaseSha: candidate?.scopeBaseSha ?? null,
      reviewAttemptId,
      stageAttemptId,
      reviewRound,
    });
  } catch (error) {
    if (isStageAttemptConflict(error)) {
      throw conflict("This review stage already has a decision. Read the task again and retry.", {
        code: REVIEW_CANDIDATE_CODES.stateChanged,
        changed: ["stageAttemptId"],
      });
    }
    throw error;
  }
}

/** Decisions of one task, newest first. No comment body. */
export async function listExecutionDecisions(
  db: Pick<Db, "select">,
  input: { companyId: string; issueId: string; stageId?: string; reviewAttemptId?: string; limit?: number },
): Promise<IssueExecutionDecisionRecord[]> {
  const limit = Math.min(Math.max(Math.trunc(input.limit ?? 50) || 50, 1), 200);
  const rows = await db.select({
    id: issueExecutionDecisions.id,
    stageId: issueExecutionDecisions.stageId,
    stageType: issueExecutionDecisions.stageType,
    outcome: issueExecutionDecisions.outcome,
    actorAgentId: issueExecutionDecisions.actorAgentId,
    actorUserId: issueExecutionDecisions.actorUserId,
    createdByRunId: issueExecutionDecisions.createdByRunId,
    createdAt: issueExecutionDecisions.createdAt,
    reviewRound: issueExecutionDecisions.reviewRound,
    reviewAttemptId: issueExecutionDecisions.reviewAttemptId,
    stageAttemptId: issueExecutionDecisions.stageAttemptId,
    candidateKind: issueExecutionDecisions.candidateKind,
    candidateSha: issueExecutionDecisions.candidateSha,
    candidateRepositoryId: issueExecutionDecisions.candidateRepositoryId,
    candidateDocumentRevisionId: issueExecutionDecisions.candidateDocumentRevisionId,
    candidateGeneration: issueExecutionDecisions.candidateGeneration,
    candidateTrust: issueExecutionDecisions.candidateTrust,
    scopeType: issueExecutionDecisions.scopeType,
    scopeBaseSha: issueExecutionDecisions.scopeBaseSha,
  }).from(issueExecutionDecisions).where(and(
    eq(issueExecutionDecisions.companyId, input.companyId),
    eq(issueExecutionDecisions.issueId, input.issueId),
    ...(input.stageId ? [eq(issueExecutionDecisions.stageId, input.stageId)] : []),
    ...(input.reviewAttemptId ? [eq(issueExecutionDecisions.reviewAttemptId, input.reviewAttemptId)] : []),
  )).orderBy(desc(issueExecutionDecisions.createdAt), desc(issueExecutionDecisions.id)).limit(limit);
  return rows.map((row) => ({
    id: row.id,
    stageId: row.stageId,
    stageType: row.stageType as IssueExecutionDecisionRecord["stageType"],
    outcome: row.outcome as IssueExecutionDecisionRecord["outcome"],
    actorAgentId: row.actorAgentId,
    actorUserId: row.actorUserId,
    createdByRunId: row.createdByRunId,
    createdAt: row.createdAt,
    reviewRound: row.reviewRound,
    reviewAttemptId: row.reviewAttemptId,
    stageAttemptId: row.stageAttemptId,
    candidate: row.candidateKind ? {
      kind: row.candidateKind as "git_commit" | "document_revision",
      sha: row.candidateSha,
      repositoryId: row.candidateRepositoryId,
      documentRevisionId: row.candidateDocumentRevisionId,
      generation: row.candidateGeneration,
      trust: row.candidateTrust as IssueReviewCoverageTrust | null,
      scope: row.scopeType ? { type: row.scopeType as "whole" | "delta", baseSha: row.scopeBaseSha } : null,
    } : null,
  }));
}
