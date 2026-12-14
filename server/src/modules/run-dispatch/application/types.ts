import type {
  QueuedRunStalenessErrorCode,
  ScheduledRetryGateErrorCode,
} from "../domain/policy.js";

export type QueuedRunEvent = {
  kind: "run_queued";
  companyId: string;
  runId: string;
  agentId: string;
  invocationSource: string;
  triggerDetail: string | null;
  wakeupRequestId: string | null;
};

export type RunStatusEvent = {
  kind: "run_status_published";
  companyId: string;
  runId: string;
  agentId: string;
  status: string;
  invocationSource: string;
  triggerDetail: string | null;
  error: string | null;
  errorCode: string | null;
  /** Source-only projection from the committed run; never its full wake context. */
  contextSource: string | null;
  startedAt: Date | null;
  finishedAt: Date | null;
  result: Record<string, unknown>;
  issueId: string | null;
  previousStatus: string | null;
};

/**
 * A held answer's escalation comment committed and the assignee has a lead:
 * after commit, create one addressed card for the lead and wake the lead on it.
 */
export type AnswerEscalationLeadCard = {
  kind: "answer_escalation_lead_card";
  companyId: string;
  issueId: string;
  leadAgentId: string;
  interactionId: string;
  cause: string;
  idempotencyKey: string;
  prompt: string;
  detailsMarkdown: string;
};

/** Explicit event payloads a caller publishes after the semantic transaction commits. */
export type PostCommitEffect = QueuedRunEvent | RunStatusEvent | AnswerEscalationLeadCard;

export type PromoteScheduledRetryOutcome =
  | { outcome: "promoted"; postCommitEffects: PostCommitEffect[] }
  | {
      outcome: "gate_suppressed";
      reason: string;
      errorCode: ScheduledRetryGateErrorCode;
    }
  | { outcome: "not_promoted" };

export type CancelStaleQueuedRunOutcome =
  | { outcome: "not_stale" }
  | { outcome: "deferred"; postCommitEffects: PostCommitEffect[] }
  /** The run's status no longer matched the phase the caller expected; a concurrent writer already won. */
  | { outcome: "lost_race" }
  | {
      outcome: "cancelled";
      reason: string;
      errorCode: QueuedRunStalenessErrorCode;
      postCommitEffects: PostCommitEffect[];
    };

export type RunDispatchApplicationErrorCode = "run_not_found";

export class RunDispatchApplicationError extends Error {
  constructor(
    readonly code: RunDispatchApplicationErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "RunDispatchApplicationError";
  }
}
