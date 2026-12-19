import { describe, expect, it } from "vitest";
import {
  applyIssueExecutionPolicyTransition,
  assertExpectedExecutionStageMatch,
  normalizeIssueExecutionPolicy,
  parseIssueExecutionState,
  stripMonitorFromExecutionPolicy,
} from "../services/issue-execution-policy.ts";
import type { IssueExecutionPolicy, IssueExecutionState } from "@paperclipai/shared";
import { buildExecutionPolicy } from "../../../ui/src/lib/issue-execution-policy.ts";

const coderAgentId = "11111111-1111-4111-8111-111111111111";
const qaAgentId = "22222222-2222-4222-8222-222222222222";
const ctoAgentId = "33333333-3333-4333-8333-333333333333";
const ctoUserId = "cto-user";
const boardUserId = "board-user";

describe("stripMonitorFromExecutionPolicy", () => {
  it.each([
    { stages: [] },
    { stages: [{ type: "review", participants: [{ type: "user", userId: boardUserId }] }] },
  ])("retains review limits and protected authorization after monitor cleanup with $stages.length stages", ({ stages }) => {
    const policy = normalizeIssueExecutionPolicy({
      maxReviewRounds: 4,
      authorizationPolicy: { protectedAgent: { blockAssignment: true, blockReason: "Protected executor" } },
      stages,
      monitor: { nextCheckAt: "2099-01-01T00:00:00.000Z" },
    })!;
    const { monitor: _monitor, ...retainedPolicy } = policy;
    expect(stripMonitorFromExecutionPolicy(policy)).toEqual(retainedPolicy);
  });

  it("removes an otherwise empty monitor-only policy", () => {
    const policy = normalizeIssueExecutionPolicy({ monitor: { nextCheckAt: "2099-01-01T00:00:00.000Z" } });
    expect(stripMonitorFromExecutionPolicy(policy)).toBeNull();
    expect(stripMonitorFromExecutionPolicy(null)).toBeNull();
  });
});

function makePolicy(
  stages: Array<{ type: "review" | "approval"; participants: Array<{ type: "agent" | "user"; agentId?: string; userId?: string }> }>,
) {
  return normalizeIssueExecutionPolicy({ stages })!;
}

function twoStagePolicy() {
  return makePolicy([
    { type: "review", participants: [{ type: "agent", agentId: qaAgentId }] },
    { type: "approval", participants: [{ type: "user", userId: ctoUserId }] },
  ]);
}

function reviewOnlyPolicy() {
  return makePolicy([
    { type: "review", participants: [{ type: "agent", agentId: qaAgentId }] },
  ]);
}

function approvalOnlyPolicy() {
  return makePolicy([
    { type: "approval", participants: [{ type: "user", userId: ctoUserId }] },
  ]);
}

describe("normalizeIssueExecutionPolicy", () => {
  it("returns null for null/undefined input", () => {
    expect(normalizeIssueExecutionPolicy(null)).toBeNull();
    expect(normalizeIssueExecutionPolicy(undefined)).toBeNull();
  });

  it("returns null when stages are empty", () => {
    expect(normalizeIssueExecutionPolicy({ stages: [] })).toBeNull();
  });

  it("retains an independent review limit through removing and restoring the last reviewer", () => {
    const original = normalizeIssueExecutionPolicy({
      maxReviewRounds: 4,
      stages: [{ type: "review", participants: [{ type: "agent", agentId: qaAgentId }] }],
    });
    const edited = buildExecutionPolicy({ existingPolicy: original, reviewerValues: [], approverValues: [] });
    const saved = normalizeIssueExecutionPolicy(edited);
    expect(saved).toEqual({ mode: "normal", commentRequired: true, stages: [], maxReviewRounds: 4 });
    expect(applyIssueExecutionPolicyTransition({
      issue: { status: "in_progress", assigneeAgentId: coderAgentId },
      policy: saved, requestedStatus: "done", requestedAssigneePatch: {}, actor: { agentId: coderAgentId },
    })).toEqual({ patch: {} });
    expect(normalizeIssueExecutionPolicy(buildExecutionPolicy({
      existingPolicy: saved, reviewerValues: [`agent:${qaAgentId}`], approverValues: [],
    }))).toMatchObject({ maxReviewRounds: 4, stages: [{ type: "review" }] });
  });

  it("throws when all participants are invalid (missing agentId)", () => {
    expect(() =>
      normalizeIssueExecutionPolicy({
        stages: [{ type: "review", participants: [{ type: "agent" }] }],
      }),
    ).toThrow("Invalid execution policy");
  });

  it("deduplicates participants within a stage", () => {
    const result = normalizeIssueExecutionPolicy({
      stages: [
        {
          type: "review",
          participants: [
            { type: "agent", agentId: qaAgentId },
            { type: "agent", agentId: qaAgentId },
          ],
        },
      ],
    });
    expect(result!.stages[0].participants).toHaveLength(1);
  });

  it("assigns UUIDs to stages and participants", () => {
    const result = normalizeIssueExecutionPolicy({
      stages: [
        { type: "review", participants: [{ type: "agent", agentId: qaAgentId }] },
      ],
    });
    expect(result!.stages[0].id).toBeDefined();
    expect(result!.stages[0].participants[0].id).toBeDefined();
  });

  it("always sets commentRequired to true", () => {
    const result = normalizeIssueExecutionPolicy({
      commentRequired: false,
      stages: [
        { type: "review", participants: [{ type: "agent", agentId: qaAgentId }] },
      ],
    });
    expect(result!.commentRequired).toBe(true);
  });

  it("defaults mode to normal", () => {
    const result = normalizeIssueExecutionPolicy({
      stages: [
        { type: "review", participants: [{ type: "agent", agentId: qaAgentId }] },
      ],
    });
    expect(result!.mode).toBe("normal");
  });

  it("rejects approvalsNeeded values above 1", () => {
    expect(() =>
      normalizeIssueExecutionPolicy({
        stages: [
          {
            type: "review",
            approvalsNeeded: 2,
            participants: [{ type: "agent", agentId: qaAgentId }],
          },
        ],
      }),
    ).toThrow("Invalid execution policy");
  });

  it("throws for invalid input", () => {
    expect(() => normalizeIssueExecutionPolicy({ stages: [{ type: "invalid_type" }] })).toThrow();
  });

  it("keeps monitor-only policies", () => {
    const result = normalizeIssueExecutionPolicy({
      monitor: {
        nextCheckAt: "2026-04-11T12:30:00.000Z",
        notes: "Check deployment",
        externalRef: "https://example.test/deploy?token=secret",
      },
      stages: [],
    });
    expect(result).toMatchObject({
      stages: [],
      monitor: {
        nextCheckAt: "2026-04-11T12:30:00.000Z",
        notes: "Check deployment",
        scheduledBy: "assignee",
        externalRef: "[redacted]",
      },
    });
  });
});

describe("parseIssueExecutionState", () => {
  it("returns null for null/undefined", () => {
    expect(parseIssueExecutionState(null)).toBeNull();
    expect(parseIssueExecutionState(undefined)).toBeNull();
  });

  it("returns null for invalid shape", () => {
    expect(parseIssueExecutionState({ status: "bogus" })).toBeNull();
  });

  it("parses a valid state", () => {
    const state = parseIssueExecutionState({
      status: "pending",
      currentStageId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      currentStageIndex: 0,
      currentStageType: "review",
      currentParticipant: { type: "agent", agentId: qaAgentId },
      returnAssignee: { type: "agent", agentId: coderAgentId },
      completedStageIds: [],
      lastDecisionId: null,
      lastDecisionOutcome: null,
    });
    expect(state).not.toBeNull();
    expect(state!.status).toBe("pending");
  });
});

describe("issue execution policy transitions", () => {
  describe("happy path: executor → review → approval → done", () => {
    const policy = twoStagePolicy();

    it("routes executor completion into review", () => {
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_progress",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: null,
        },
        policy,
        requestedStatus: "done",
        requestedAssigneePatch: {},
        actor: { agentId: coderAgentId },
        commentBody: "Implemented the feature",
      });

      expect(result.patch.status).toBe("in_review");
      expect(result.patch.assigneeAgentId).toBe(qaAgentId);
      expect(result.patch.executionState).toMatchObject({
        status: "pending",
        currentStageType: "review",
        returnAssignee: { type: "agent", agentId: coderAgentId },
      });
      expect(result.decision).toBeUndefined();
    });

    it("carries loose review instructions on the pending handoff", () => {
      const reviewInstructions = [
        "Please focus on whether the migration path is reversible.",
        "",
        "- Check failure handling",
        "- Call out any unclear operator instructions",
      ].join("\n");

      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_progress",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: null,
        },
        policy,
        requestedStatus: "done",
        requestedAssigneePatch: {},
        actor: { agentId: coderAgentId },
        commentBody: "Implemented the migration",
        reviewRequest: { instructions: reviewInstructions },
      });

      expect(result.patch.executionState).toMatchObject({
        status: "pending",
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: qaAgentId },
        reviewRequest: { instructions: reviewInstructions },
      });
    });

    it("clears loose review instructions with explicit null during a stage transition", () => {
      const reviewStageId = policy.stages[0].id;
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_progress",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: {
            status: "pending",
            currentStageId: reviewStageId,
            currentStageIndex: 0,
            currentStageType: "review",
            currentParticipant: { type: "agent", agentId: qaAgentId },
            returnAssignee: { type: "agent", agentId: coderAgentId },
            reviewRequest: { instructions: "Old review request" },
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: null,
          },
        },
        policy,
        requestedStatus: "in_review",
        requestedAssigneePatch: {},
        actor: { agentId: coderAgentId },
        commentBody: "Ready for review",
        reviewRequest: null,
      });

      expect(result.patch.executionState).toMatchObject({
        status: "pending",
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: qaAgentId },
        reviewRequest: null,
      });
    });

    it("reviewer approves → advances to approval stage", () => {
      const reviewStageId = policy.stages[0].id;
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: qaAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: {
            status: "pending",
            currentStageId: reviewStageId,
            currentStageIndex: 0,
            currentStageType: "review",
            currentParticipant: { type: "agent", agentId: qaAgentId },
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: null,
          },
        },
        policy,
        requestedStatus: "done",
        requestedAssigneePatch: {},
        actor: { agentId: qaAgentId },
        commentBody: "QA signoff complete",
      });

      expect(result.patch.status).toBe("in_review");
      expect(result.patch.assigneeAgentId).toBeNull();
      expect(result.patch.assigneeUserId).toBe(ctoUserId);
      expect(result.patch.executionState).toMatchObject({
        status: "pending",
        currentStageType: "approval",
        completedStageIds: [reviewStageId],
        currentParticipant: { type: "user", userId: ctoUserId },
      });
      expect(result.decision).toMatchObject({
        stageId: reviewStageId,
        stageType: "review",
        outcome: "approved",
      });
    });

    it("lets a reviewer provide loose instructions for the next approval stage", () => {
      const reviewStageId = policy.stages[0].id;
      const approvalInstructions = "Please decide whether this is ready to ship, with any launch caveats.";
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: qaAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: {
            status: "pending",
            currentStageId: reviewStageId,
            currentStageIndex: 0,
            currentStageType: "review",
            currentParticipant: { type: "agent", agentId: qaAgentId },
            returnAssignee: { type: "agent", agentId: coderAgentId },
            reviewRequest: { instructions: "Review the implementation details." },
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: null,
          },
        },
        policy,
        requestedStatus: "done",
        requestedAssigneePatch: {},
        actor: { agentId: qaAgentId },
        commentBody: "QA signoff complete",
        reviewRequest: { instructions: approvalInstructions },
      });

      expect(result.patch.executionState).toMatchObject({
        status: "pending",
        currentStageType: "approval",
        currentParticipant: { type: "user", userId: ctoUserId },
        reviewRequest: { instructions: approvalInstructions },
      });
    });

    it("approver approves → marks completed (allows done)", () => {
      const reviewStageId = policy.stages[0].id;
      const approvalStageId = policy.stages[1].id;
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: null,
          assigneeUserId: ctoUserId,
          executionPolicy: policy,
          executionState: {
            status: "pending",
            currentStageId: approvalStageId,
            currentStageIndex: 1,
            currentStageType: "approval",
            currentParticipant: { type: "user", userId: ctoUserId },
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: [reviewStageId],
            lastDecisionId: null,
            lastDecisionOutcome: null,
          },
        },
        policy,
        requestedStatus: "done",
        requestedAssigneePatch: {},
        actor: { userId: ctoUserId },
        commentBody: "Approved, ship it",
      });

      expect(result.patch.executionState).toMatchObject({
        status: "completed",
        completedStageIds: expect.arrayContaining([reviewStageId, approvalStageId]),
        lastDecisionOutcome: "approved",
      });
      expect(result.decision).toMatchObject({
        stageId: approvalStageId,
        stageType: "approval",
        outcome: "approved",
      });
      // status should NOT be overridden — caller can set done
      expect(result.patch.status).toBeUndefined();
    });
  });

  describe("changes requested flow", () => {
    const policy = twoStagePolicy();
    const reviewStageId = policy.stages[0].id;

    it("reviewer requests changes → returns to executor", () => {
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: qaAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: {
            status: "pending",
            currentStageId: reviewStageId,
            currentStageIndex: 0,
            currentStageType: "review",
            currentParticipant: { type: "agent", agentId: qaAgentId },
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: null,
          },
        },
        policy,
        requestedStatus: "in_progress",
        requestedAssigneePatch: {},
        actor: { agentId: qaAgentId },
        commentBody: "Needs another pass on edge cases",
      });

      expect(result.patch.status).toBe("in_progress");
      expect(result.patch.assigneeAgentId).toBe(coderAgentId);
      expect(result.patch.executionState).toMatchObject({
        status: "changes_requested",
        currentStageType: "review",
        returnAssignee: { type: "agent", agentId: coderAgentId },
        lastDecisionOutcome: "changes_requested",
      });
      expect(result.decision).toMatchObject({
        stageId: reviewStageId,
        stageType: "review",
        outcome: "changes_requested",
      });
    });

    it("executor re-submits after changes → returns to same review stage", () => {
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_progress",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: {
            status: "changes_requested",
            currentStageId: reviewStageId,
            currentStageIndex: 0,
            currentStageType: "review",
            currentParticipant: { type: "agent", agentId: qaAgentId },
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: "changes_requested",
          },
        },
        policy,
        requestedStatus: "done",
        requestedAssigneePatch: {},
        actor: { agentId: coderAgentId },
        commentBody: "Fixed edge cases",
      });

      expect(result.patch.status).toBe("in_review");
      expect(result.patch.assigneeAgentId).toBe(qaAgentId);
      expect(result.patch.executionState).toMatchObject({
        status: "pending",
        currentStageId: reviewStageId,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: qaAgentId },
      });
    });
  });

  describe("review-only policy (no approval stage)", () => {
    const policy = reviewOnlyPolicy();
    const reviewStageId = policy.stages[0].id;

    it("reviewer approval completes the policy", () => {
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: qaAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: {
            status: "pending",
            currentStageId: reviewStageId,
            currentStageIndex: 0,
            currentStageType: "review",
            currentParticipant: { type: "agent", agentId: qaAgentId },
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: null,
          },
        },
        policy,
        requestedStatus: "done",
        requestedAssigneePatch: {},
        actor: { agentId: qaAgentId },
        commentBody: "LGTM",
      });

      expect(result.patch.executionState).toMatchObject({
        status: "completed",
        completedStageIds: [reviewStageId],
        lastDecisionOutcome: "approved",
      });
      expect(result.decision).toMatchObject({
        stageType: "review",
        outcome: "approved",
      });
    });
  });

  describe("approval-only policy (no review stage)", () => {
    const policy = approvalOnlyPolicy();

    it("executor completion routes directly to approval", () => {
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_progress",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: null,
        },
        policy,
        requestedStatus: "done",
        requestedAssigneePatch: {},
        actor: { agentId: coderAgentId },
        commentBody: "Done",
      });

      expect(result.patch.status).toBe("in_review");
      expect(result.patch.assigneeUserId).toBe(ctoUserId);
      expect(result.patch.executionState).toMatchObject({
        status: "pending",
        currentStageType: "approval",
      });
    });
  });

  describe("access control", () => {
    const policy = twoStagePolicy();
    const reviewStageId = policy.stages[0].id;

    it("non-participant cannot advance the active stage", () => {
      expect(() =>
        applyIssueExecutionPolicyTransition({
          issue: {
            status: "in_review",
            assigneeAgentId: qaAgentId,
            assigneeUserId: null,
            executionPolicy: policy,
            executionState: {
              status: "pending",
              currentStageId: reviewStageId,
              currentStageIndex: 0,
              currentStageType: "review",
              currentParticipant: { type: "agent", agentId: qaAgentId },
              returnAssignee: { type: "agent", agentId: coderAgentId },
              completedStageIds: [],
              lastDecisionId: null,
              lastDecisionOutcome: null,
            },
          },
          policy,
          requestedStatus: "done",
          requestedAssigneePatch: { assigneeUserId: boardUserId },
          actor: { agentId: coderAgentId },
          commentBody: "Trying to bypass review",
        }),
      ).toThrow("Only the active reviewer or approver can advance");
    });

    it("board override can cancel an active review without recording an approval decision", () => {
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: qaAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: {
            status: "pending",
            currentStageId: reviewStageId,
            currentStageIndex: 0,
            currentStageType: "review",
            currentParticipant: { type: "agent", agentId: qaAgentId },
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: null,
          },
        },
        policy,
        requestedStatus: "cancelled",
        requestedAssigneePatch: {},
        actor: { userId: boardUserId },
        allowBoardOverride: true,
        commentBody: "Cancelling this task",
      });

      expect(result.patch).toEqual({ executionState: null });
      expect(result.decision).toBeUndefined();
      expect(result.workflowControlledAssignment).toBeUndefined();
    });

    it("board override can cancel a drifted pending review without rebuilding the pending stage", () => {
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "blocked",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: {
            status: "pending",
            currentStageId: reviewStageId,
            currentStageIndex: 0,
            currentStageType: "review",
            currentParticipant: { type: "agent", agentId: qaAgentId },
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: null,
          },
        },
        policy,
        requestedStatus: "cancelled",
        requestedAssigneePatch: {},
        actor: { userId: boardUserId },
        allowBoardOverride: true,
        commentBody: "Cancelling this drifted task",
      });

      expect(result.patch).toEqual({ executionState: null });
      expect(result.decision).toBeUndefined();
      expect(result.workflowControlledAssignment).toBeUndefined();
    });

    it("board override reassignment to an eligible participant re-pends the stage", () => {
      const multiReviewerPolicy = makePolicy([
        {
          type: "review",
          participants: [
            { type: "agent", agentId: qaAgentId },
            { type: "agent", agentId: ctoAgentId },
          ],
        },
      ]);
      const multiReviewerStageId = multiReviewerPolicy.stages[0].id;
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: qaAgentId,
          assigneeUserId: null,
          executionPolicy: multiReviewerPolicy,
          executionState: {
            status: "pending",
            currentStageId: multiReviewerStageId,
            currentStageIndex: 0,
            currentStageType: "review",
            currentParticipant: { type: "agent", agentId: qaAgentId },
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: null,
          },
        },
        policy: multiReviewerPolicy,
        requestedAssigneePatch: { assigneeAgentId: ctoAgentId },
        actor: { userId: boardUserId },
        allowBoardOverride: true,
        commentBody: "Swapping the reviewer",
      });

      expect(result.patch.status).toBe("in_review");
      expect(result.patch.assigneeAgentId).toBe(ctoAgentId);
      expect(result.patch.assigneeUserId).toBeNull();
      expect(result.patch.executionState).toMatchObject({
        status: "pending",
        currentStageId: multiReviewerStageId,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: ctoAgentId },
        returnAssignee: { type: "agent", agentId: coderAgentId },
      });
      expect(result.decision).toBeUndefined();
    });

    it("board override reassignment to a non-participant dissolves the review", () => {
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: qaAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: {
            status: "pending",
            currentStageId: reviewStageId,
            currentStageIndex: 0,
            currentStageType: "review",
            currentParticipant: { type: "agent", agentId: qaAgentId },
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: null,
          },
        },
        policy,
        requestedAssigneePatch: { assigneeAgentId: coderAgentId },
        actor: { userId: boardUserId },
        allowBoardOverride: true,
        commentBody: "Handing the task back",
      });

      expect(result.patch).toEqual({ executionState: null, status: "in_progress" });
      expect(result.decision).toBeUndefined();
      expect(result.workflowControlledAssignment).toBeUndefined();
    });

    it("board override unassignment dissolves the review instead of stranding in_review", () => {
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: qaAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: {
            status: "pending",
            currentStageId: reviewStageId,
            currentStageIndex: 0,
            currentStageType: "review",
            currentParticipant: { type: "agent", agentId: qaAgentId },
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: null,
          },
        },
        policy,
        requestedAssigneePatch: { assigneeAgentId: null, assigneeUserId: null },
        actor: { userId: boardUserId },
        allowBoardOverride: true,
        commentBody: "Unassigning the reviewer",
      });

      expect(result.patch).toEqual({ executionState: null, status: "in_progress" });
      expect(result.decision).toBeUndefined();
      expect(result.workflowControlledAssignment).toBeUndefined();
    });

    it("non-participant can still post non-advancing updates", () => {
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: qaAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: {
            status: "pending",
            currentStageId: reviewStageId,
            currentStageIndex: 0,
            currentStageType: "review",
            currentParticipant: { type: "agent", agentId: qaAgentId },
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: null,
          },
        },
        policy,
        requestedStatus: undefined,
        requestedAssigneePatch: {},
        actor: { agentId: coderAgentId },
        commentBody: "Just a note",
      });

      // No error — just no patch modifications
      expect(result.patch).toEqual({});
    });
  });

  describe("comment requirements", () => {
    const policy = twoStagePolicy();
    const reviewStageId = policy.stages[0].id;

    it("approval without comment throws", () => {
      expect(() =>
        applyIssueExecutionPolicyTransition({
          issue: {
            status: "in_review",
            assigneeAgentId: qaAgentId,
            assigneeUserId: null,
            executionPolicy: policy,
            executionState: {
              status: "pending",
              currentStageId: reviewStageId,
              currentStageIndex: 0,
              currentStageType: "review",
              currentParticipant: { type: "agent", agentId: qaAgentId },
              returnAssignee: { type: "agent", agentId: coderAgentId },
              completedStageIds: [],
              lastDecisionId: null,
              lastDecisionOutcome: null,
            },
          },
          policy,
          requestedStatus: "done",
          requestedAssigneePatch: {},
          actor: { agentId: qaAgentId },
          commentBody: "",
        }),
      ).toThrow(/Approving a review or approval stage requires a comment.*same PATCH request.*prior comments are not considered/);
    });

    it("changes requested without comment throws", () => {
      expect(() =>
        applyIssueExecutionPolicyTransition({
          issue: {
            status: "in_review",
            assigneeAgentId: qaAgentId,
            assigneeUserId: null,
            executionPolicy: policy,
            executionState: {
              status: "pending",
              currentStageId: reviewStageId,
              currentStageIndex: 0,
              currentStageType: "review",
              currentParticipant: { type: "agent", agentId: qaAgentId },
              returnAssignee: { type: "agent", agentId: coderAgentId },
              completedStageIds: [],
              lastDecisionId: null,
              lastDecisionOutcome: null,
            },
          },
          policy,
          requestedStatus: "in_progress",
          requestedAssigneePatch: {},
          actor: { agentId: qaAgentId },
          commentBody: null,
        }),
      ).toThrow(/Requesting changes requires a comment.*same PATCH request.*prior comments are not considered/);
    });

    it("whitespace-only comment is treated as empty", () => {
      expect(() =>
        applyIssueExecutionPolicyTransition({
          issue: {
            status: "in_review",
            assigneeAgentId: qaAgentId,
            assigneeUserId: null,
            executionPolicy: policy,
            executionState: {
              status: "pending",
              currentStageId: reviewStageId,
              currentStageIndex: 0,
              currentStageType: "review",
              currentParticipant: { type: "agent", agentId: qaAgentId },
              returnAssignee: { type: "agent", agentId: coderAgentId },
              completedStageIds: [],
              lastDecisionId: null,
              lastDecisionOutcome: null,
            },
          },
          policy,
          requestedStatus: "done",
          requestedAssigneePatch: {},
          actor: { agentId: qaAgentId },
          commentBody: "   ",
        }),
      ).toThrow("requires a comment");
    });
  });

  describe("policy removal mid-flow", () => {
    it("clears execution state when policy removed and returns to executor", () => {
      // Use a real UUID for currentStageId so parseIssueExecutionState succeeds
      const stageId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: qaAgentId,
          assigneeUserId: null,
          executionPolicy: null,
          executionState: {
            status: "pending",
            currentStageId: stageId,
            currentStageIndex: 0,
            currentStageType: "review",
            currentParticipant: { type: "agent", agentId: qaAgentId },
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: null,
          },
        },
        policy: null,
        requestedStatus: undefined,
        requestedAssigneePatch: {},
        actor: { agentId: qaAgentId },
      });

      expect(result.patch.executionState).toBeNull();
      expect(result.patch.status).toBe("in_progress");
      expect(result.patch.assigneeAgentId).toBe(coderAgentId);
    });

    it("clears execution state without assignee change when not in_review", () => {
      const stageId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_progress",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: null,
          executionState: {
            status: "changes_requested",
            currentStageId: stageId,
            currentStageIndex: 0,
            currentStageType: "review",
            currentParticipant: { type: "agent", agentId: qaAgentId },
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: "changes_requested",
          },
        },
        policy: null,
        requestedStatus: undefined,
        requestedAssigneePatch: {},
        actor: { agentId: coderAgentId },
      });

      expect(result.patch.executionState).toBeNull();
      // Not in_review, so no status/assignee change
      expect(result.patch.status).toBeUndefined();
    });
  });

  describe("reopening from done/cancelled clears state", () => {
    it("reopening a done issue clears execution state", () => {
      const policy = twoStagePolicy();
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "done",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: {
            status: "completed",
            currentStageId: null,
            currentStageIndex: null,
            currentStageType: null,
            currentParticipant: null,
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: [policy.stages[0].id, policy.stages[1].id],
            lastDecisionId: null,
            lastDecisionOutcome: "approved",
          },
        },
        policy,
        requestedStatus: "todo",
        requestedAssigneePatch: {},
        actor: { userId: boardUserId },
      });

      expect(result.patch.executionState).toBeNull();
    });
  });

  describe("no-op transitions", () => {
    const policy = twoStagePolicy();
    const reviewStageId = policy.stages[0].id;

    it("non-done status change without review context is a no-op", () => {
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_progress",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: null,
        },
        policy,
        requestedStatus: "blocked",
        requestedAssigneePatch: {},
        actor: { agentId: coderAgentId },
      });

      expect(result.patch).toEqual({});
    });

    it("coerces a malformed executor in_review patch into the first policy stage", () => {
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_progress",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: null,
        },
        policy,
        requestedStatus: "in_review",
        requestedAssigneePatch: { assigneeUserId: boardUserId },
        actor: { agentId: coderAgentId },
      });

      expect(result.patch).toMatchObject({
        status: "in_review",
        assigneeAgentId: qaAgentId,
        assigneeUserId: null,
        executionState: {
          status: "pending",
          currentStageType: "review",
          currentParticipant: { type: "agent", agentId: qaAgentId },
          returnAssignee: { type: "agent", agentId: coderAgentId },
        },
      });
    });

    it("reasserts the active stage when issue status drifted out of in_review", () => {
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_progress",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: {
            status: "pending",
            currentStageId: reviewStageId,
            currentStageIndex: 0,
            currentStageType: "review",
            currentParticipant: { type: "agent", agentId: qaAgentId },
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: null,
          },
        },
        policy,
        requestedStatus: "in_progress",
        requestedAssigneePatch: { assigneeAgentId: coderAgentId },
        actor: { agentId: coderAgentId },
      });

      expect(result.patch).toMatchObject({
        status: "in_review",
        assigneeAgentId: qaAgentId,
        assigneeUserId: null,
        executionState: {
          status: "pending",
          currentStageId: reviewStageId,
          currentStageType: "review",
          currentParticipant: { type: "agent", agentId: qaAgentId },
        },
      });
    });

    it("no policy and no state is a no-op", () => {
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_progress",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: null,
          executionState: null,
        },
        policy: null,
        requestedStatus: "done",
        requestedAssigneePatch: {},
        actor: { agentId: coderAgentId },
      });

      expect(result.patch).toEqual({});
    });

    it("does not auto-start workflow when policy is added to an already in_review issue", () => {
      const reviewOnly = reviewOnlyPolicy();
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: null,
          assigneeUserId: boardUserId,
          executionPolicy: null,
          executionState: null,
        },
        policy: reviewOnly,
        requestedStatus: undefined,
        requestedAssigneePatch: {},
        actor: { userId: boardUserId },
      });

      expect(result.patch).toEqual({});
    });
  });

  describe("multi-participant stages", () => {
    it("selects the preferred participant when explicitly requested", () => {
      const policy = makePolicy([
        {
          type: "review",
          participants: [
            { type: "agent", agentId: qaAgentId },
            { type: "agent", agentId: ctoAgentId },
          ],
        },
      ]);

      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_progress",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: null,
        },
        policy,
        requestedStatus: "done",
        requestedAssigneePatch: { assigneeAgentId: ctoAgentId },
        actor: { agentId: coderAgentId },
        commentBody: "Ready for review",
      });

      expect(result.patch.assigneeAgentId).toBe(ctoAgentId);
    });

    it("falls back to first participant when no preference given", () => {
      const policy = makePolicy([
        {
          type: "review",
          participants: [
            { type: "agent", agentId: qaAgentId },
            { type: "agent", agentId: ctoAgentId },
          ],
        },
      ]);

      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_progress",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: null,
        },
        policy,
        requestedStatus: "done",
        requestedAssigneePatch: {},
        actor: { agentId: coderAgentId },
        commentBody: "Ready for review",
      });

      expect(result.patch.assigneeAgentId).toBe(qaAgentId);
    });

    it("excludes the return assignee from participant selection", () => {
      const policy = makePolicy([
        {
          type: "review",
          participants: [
            { type: "agent", agentId: coderAgentId },
            { type: "agent", agentId: qaAgentId },
          ],
        },
      ]);

      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_progress",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: null,
        },
        policy,
        requestedStatus: "done",
        requestedAssigneePatch: {},
        actor: { agentId: coderAgentId },
        commentBody: "Done",
      });

      // coderAgentId is the returnAssignee, so QA should be selected
      expect(result.patch.assigneeAgentId).toBe(qaAgentId);
    });

    it("skips a self-review-only stage and completes the workflow", () => {
      const policy = makePolicy([
        {
          type: "review",
          participants: [{ type: "agent", agentId: coderAgentId }],
        },
      ]);

      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_progress",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: null,
        },
        policy,
        requestedStatus: "done",
        requestedAssigneePatch: {},
        actor: { agentId: coderAgentId },
        commentBody: "Done",
      });

      expect(result.patch).toMatchObject({
        executionState: {
          status: "completed",
          currentStageType: null,
          currentParticipant: null,
          returnAssignee: { type: "agent", agentId: coderAgentId },
          completedStageIds: [policy.stages[0].id],
        },
      });
      expect(result.patch.status).toBeUndefined();
      expect(result.patch.assigneeAgentId).toBeUndefined();
    });

    it("skips a self-review-only review stage and advances to approval", () => {
      const policy = makePolicy([
        {
          type: "review",
          participants: [{ type: "agent", agentId: coderAgentId }],
        },
        {
          type: "approval",
          participants: [{ type: "user", userId: ctoUserId }],
        },
      ]);

      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_progress",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: null,
        },
        policy,
        requestedStatus: "done",
        requestedAssigneePatch: {},
        actor: { agentId: coderAgentId },
        commentBody: "Done",
      });

      expect(result.patch).toMatchObject({
        status: "in_review",
        assigneeAgentId: null,
        assigneeUserId: ctoUserId,
        executionState: {
          status: "pending",
          currentStageType: "approval",
          currentParticipant: { type: "user", userId: ctoUserId },
          returnAssignee: { type: "agent", agentId: coderAgentId },
          completedStageIds: [policy.stages[0].id],
        },
      });
    });
  });

  describe("final stage completion terminates the policy (#7893)", () => {
    function threeStagePolicy() {
      return makePolicy([
        { type: "review", participants: [{ type: "agent", agentId: qaAgentId }] },
        { type: "review", participants: [{ type: "agent", agentId: ctoAgentId }] },
        { type: "approval", participants: [{ type: "user", userId: ctoUserId }] },
      ]);
    }

    it("final-stage approval completes even when earlier completedStageIds are stale", () => {
      const policy = threeStagePolicy();
      const approvalStageId = policy.stages[2].id;
      // completedStageIds reference stage ids from a previous version of the
      // embedded policy (stage ids regenerate when the policy is re-sent or
      // edited mid-flow); only the active final stage id still matches.
      const staleStageIds = [
        "99999999-9999-4999-8999-999999999991",
        "99999999-9999-4999-8999-999999999992",
      ];
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: null,
          assigneeUserId: ctoUserId,
          executionPolicy: policy,
          executionState: {
            status: "pending",
            currentStageId: approvalStageId,
            currentStageIndex: 2,
            currentStageType: "approval",
            currentParticipant: { type: "user", userId: ctoUserId },
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: staleStageIds,
            lastDecisionId: null,
            lastDecisionOutcome: "approved",
          },
        },
        policy,
        requestedStatus: "done",
        requestedAssigneePatch: {},
        actor: { userId: ctoUserId },
        commentBody: "Approved, ship it",
      });

      // Must terminate the policy, not wrap around to the first stage.
      expect(result.patch.executionState).toMatchObject({
        status: "completed",
        completedStageIds: expect.arrayContaining([...staleStageIds, approvalStageId]),
        lastDecisionOutcome: "approved",
      });
      expect(result.patch.status).toBeUndefined();
      expect(result.patch.assigneeAgentId).toBeUndefined();
      expect(result.decision).toMatchObject({
        stageId: approvalStageId,
        stageType: "approval",
        outcome: "approved",
      });
    });

    it("non-final stage approval still advances forward to the next stage", () => {
      const policy = threeStagePolicy();
      const firstStageId = policy.stages[0].id;
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: qaAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: {
            status: "pending",
            currentStageId: firstStageId,
            currentStageIndex: 0,
            currentStageType: "review",
            currentParticipant: { type: "agent", agentId: qaAgentId },
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: null,
          },
        },
        policy,
        requestedStatus: "done",
        requestedAssigneePatch: {},
        actor: { agentId: qaAgentId },
        commentBody: "QA pass",
      });

      expect(result.patch.status).toBe("in_review");
      expect(result.patch.assigneeAgentId).toBe(ctoAgentId);
      expect(result.patch.executionState).toMatchObject({
        status: "pending",
        currentStageId: policy.stages[1].id,
        currentStageIndex: 1,
        completedStageIds: [firstStageId],
      });
    });

    it("final-stage changes requested still returns to the executor", () => {
      const policy = threeStagePolicy();
      const approvalStageId = policy.stages[2].id;
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: null,
          assigneeUserId: ctoUserId,
          executionPolicy: policy,
          executionState: {
            status: "pending",
            currentStageId: approvalStageId,
            currentStageIndex: 2,
            currentStageType: "approval",
            currentParticipant: { type: "user", userId: ctoUserId },
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: [policy.stages[0].id, policy.stages[1].id],
            lastDecisionId: null,
            lastDecisionOutcome: "approved",
          },
        },
        policy,
        requestedStatus: "in_progress",
        requestedAssigneePatch: {},
        actor: { userId: ctoUserId },
        commentBody: "Needs rework before release",
      });

      expect(result.patch.status).toBe("in_progress");
      expect(result.patch.assigneeAgentId).toBe(coderAgentId);
      expect(result.patch.executionState).toMatchObject({
        status: "changes_requested",
        currentStageId: approvalStageId,
        lastDecisionOutcome: "changes_requested",
      });
    });

    it("a completed execution state does not restart the workflow on done", () => {
      const policy = threeStagePolicy();
      // Completed state whose stage ids no longer match the current policy
      // (e.g. policy re-sent with regenerated ids after the chain finished).
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: null,
          assigneeUserId: ctoUserId,
          executionPolicy: policy,
          executionState: {
            status: "completed",
            currentStageId: null,
            currentStageIndex: null,
            currentStageType: null,
            currentParticipant: null,
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: [
              "99999999-9999-4999-8999-999999999991",
              "99999999-9999-4999-8999-999999999992",
              "99999999-9999-4999-8999-999999999993",
            ],
            lastDecisionId: null,
            lastDecisionOutcome: "approved",
          },
        },
        policy,
        requestedStatus: "done",
        requestedAssigneePatch: {},
        actor: { userId: ctoUserId },
        commentBody: "Closing out",
      });

      // No rewind to the first stage — the caller's done is allowed through.
      expect(result.patch).toEqual({});
    });
  });

  describe("changes requested with no return assignee", () => {
    it("throws when requesting changes with no return assignee", () => {
      const policy = twoStagePolicy();
      const reviewStageId = policy.stages[0].id;
      expect(() =>
        applyIssueExecutionPolicyTransition({
          issue: {
            status: "in_review",
            assigneeAgentId: qaAgentId,
            assigneeUserId: null,
            executionPolicy: policy,
            executionState: {
              status: "pending",
              currentStageId: reviewStageId,
              currentStageIndex: 0,
              currentStageType: "review",
              currentParticipant: { type: "agent", agentId: qaAgentId },
              returnAssignee: null,
              completedStageIds: [],
              lastDecisionId: null,
              lastDecisionOutcome: null,
            },
          },
          policy,
          requestedStatus: "in_progress",
          requestedAssigneePatch: {},
          actor: { agentId: qaAgentId },
          commentBody: "Changes needed",
        }),
      ).toThrow("no return assignee");
    });
  });

  describe("approval stage changes requested → bounces back to executor", () => {
    it("approver requests changes during approval stage", () => {
      const policy = twoStagePolicy();
      const reviewStageId = policy.stages[0].id;
      const approvalStageId = policy.stages[1].id;
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: null,
          assigneeUserId: ctoUserId,
          executionPolicy: policy,
          executionState: {
            status: "pending",
            currentStageId: approvalStageId,
            currentStageIndex: 1,
            currentStageType: "approval",
            currentParticipant: { type: "user", userId: ctoUserId },
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: [reviewStageId],
            lastDecisionId: null,
            lastDecisionOutcome: null,
          },
        },
        policy,
        requestedStatus: "in_progress",
        requestedAssigneePatch: {},
        actor: { userId: ctoUserId },
        commentBody: "Not happy with the approach, needs rework",
      });

      expect(result.patch.status).toBe("in_progress");
      expect(result.patch.assigneeAgentId).toBe(coderAgentId);
      expect(result.patch.executionState).toMatchObject({
        status: "changes_requested",
        currentStageType: "approval",
        lastDecisionOutcome: "changes_requested",
      });
      expect(result.decision).toMatchObject({
        stageId: approvalStageId,
        stageType: "approval",
        outcome: "changes_requested",
      });
    });
  });

  describe("resubmit after changes requested resumes at the first incomplete stage", () => {
    // Review (completed) → inserted review → approval (requested changes). The
    // inserted stage lists the approver too, so a carried-over preference for
    // the requesting stage's participant would be visible.
    const decisionId = "44444444-4444-4444-8444-444444444444";

    function insertedStagePolicy() {
      return makePolicy([
        { type: "review", participants: [{ type: "agent", agentId: qaAgentId }] },
        {
          type: "review",
          participants: [
            { type: "agent", agentId: ctoAgentId },
            { type: "user", userId: ctoUserId },
          ],
        },
        { type: "approval", participants: [{ type: "user", userId: ctoUserId }] },
      ]);
    }

    function changesRequestedAt(policy: IssueExecutionPolicy, completedStageIds: string[]): IssueExecutionState {
      return {
        status: "changes_requested",
        currentStageId: policy.stages[2].id,
        currentStageIndex: 2,
        currentStageType: "approval",
        currentParticipant: { type: "user", agentId: null, userId: ctoUserId },
        returnAssignee: { type: "agent", agentId: coderAgentId, userId: null },
        reviewRequest: null,
        completedStageIds,
        lastDecisionId: decisionId,
        lastDecisionOutcome: "changes_requested",
        changesRequestedCount: 2,
      };
    }

    function resubmit(policy: IssueExecutionPolicy, state: IssueExecutionState, requestedStatus: "in_review" | "done") {
      return applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_progress",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: state,
        },
        policy,
        requestedStatus,
        requestedAssigneePatch: {},
        actor: { agentId: coderAgentId },
        commentBody: "Addressed the requested changes",
      });
    }

    it("routes to an earlier inserted stage and keeps completed stages and counters (T1)", () => {
      const policy = insertedStagePolicy();
      const result = resubmit(policy, changesRequestedAt(policy, [policy.stages[0].id]), "in_review");

      expect(result.patch.status).toBe("in_review");
      expect(result.patch.assigneeAgentId).toBe(ctoAgentId);
      expect(result.patch.assigneeUserId).toBeNull();
      expect(result.patch.executionState).toMatchObject({
        status: "pending",
        currentStageId: policy.stages[1].id,
        currentStageIndex: 1,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: ctoAgentId },
        returnAssignee: { type: "agent", agentId: coderAgentId },
        completedStageIds: [policy.stages[0].id],
        changesRequestedCount: 2,
        lastDecisionId: decisionId,
        lastDecisionOutcome: "changes_requested",
      });
      expect(result.decision).toBeUndefined();
    });

    it("routes on to the requesting stage after the inserted stage is approved, without completing (T2)", () => {
      const policy = insertedStagePolicy();
      const resubmitted = resubmit(policy, changesRequestedAt(policy, [policy.stages[0].id]), "in_review");
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: ctoAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: resubmitted.patch.executionState as IssueExecutionState,
        },
        policy,
        requestedStatus: "done",
        requestedAssigneePatch: {},
        actor: { agentId: ctoAgentId },
        commentBody: "Inserted review approved",
      });

      expect(result.decision).toMatchObject({ stageId: policy.stages[1].id, outcome: "approved" });
      expect(result.patch.status).toBe("in_review");
      expect(result.patch.assigneeUserId).toBe(ctoUserId);
      expect(result.patch.executionState).toMatchObject({
        status: "pending",
        currentStageId: policy.stages[2].id,
        currentStageType: "approval",
        currentParticipant: { type: "user", userId: ctoUserId },
        completedStageIds: [policy.stages[0].id, policy.stages[1].id],
      });
    });

    it("still resumes at the requesting stage with the same participant when no earlier stage is incomplete (T3)", () => {
      const policy = makePolicy([
        { type: "review", participants: [{ type: "agent", agentId: qaAgentId }] },
        {
          type: "approval",
          participants: [
            { type: "user", userId: boardUserId },
            { type: "user", userId: ctoUserId },
          ],
        },
      ]);
      const result = resubmit(policy, {
        status: "changes_requested",
        currentStageId: policy.stages[1].id,
        currentStageIndex: 1,
        currentStageType: "approval",
        currentParticipant: { type: "user", agentId: null, userId: ctoUserId },
        returnAssignee: { type: "agent", agentId: coderAgentId, userId: null },
        reviewRequest: null,
        completedStageIds: [policy.stages[0].id],
        lastDecisionId: decisionId,
        lastDecisionOutcome: "changes_requested",
        changesRequestedCount: 1,
      }, "in_review");

      expect(result.patch.status).toBe("in_review");
      expect(result.patch.assigneeUserId).toBe(ctoUserId);
      expect(result.patch.executionState).toMatchObject({
        status: "pending",
        currentStageId: policy.stages[1].id,
        currentParticipant: { type: "user", userId: ctoUserId },
        completedStageIds: [policy.stages[0].id],
        changesRequestedCount: 1,
      });
    });

    it("does not re-run completed stages before the requesting stage (T4)", () => {
      const policy = insertedStagePolicy();
      const result = resubmit(
        policy,
        changesRequestedAt(policy, [policy.stages[0].id, policy.stages[1].id]),
        "in_review",
      );

      expect(result.patch.assigneeUserId).toBe(ctoUserId);
      expect(result.patch.executionState).toMatchObject({
        status: "pending",
        currentStageId: policy.stages[2].id,
        currentParticipant: { type: "user", userId: ctoUserId },
        completedStageIds: [policy.stages[0].id, policy.stages[1].id],
        changesRequestedCount: 2,
      });
    });

    it("enters the earlier incomplete stage on a done resubmit and does not close the issue (T5)", () => {
      const policy = insertedStagePolicy();
      const result = resubmit(policy, changesRequestedAt(policy, [policy.stages[0].id]), "done");

      expect(result.patch.status).toBe("in_review");
      expect(result.patch.assigneeAgentId).toBe(ctoAgentId);
      expect(result.patch.executionState).toMatchObject({
        status: "pending",
        currentStageId: policy.stages[1].id,
        completedStageIds: [policy.stages[0].id],
        changesRequestedCount: 2,
      });
      expect(result.decision).toBeUndefined();
    });

    it("honors an explicit assignee on the earlier stage", () => {
      const policy = insertedStagePolicy();
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_progress",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: changesRequestedAt(policy, [policy.stages[0].id]),
        },
        policy,
        requestedStatus: "in_review",
        requestedAssigneePatch: { assigneeUserId: ctoUserId },
        actor: { agentId: coderAgentId },
        commentBody: "Addressed the requested changes",
      });

      expect(result.patch.assigneeUserId).toBe(ctoUserId);
      expect(result.patch.executionState).toMatchObject({
        currentStageId: policy.stages[1].id,
        currentParticipant: { type: "user", userId: ctoUserId },
      });
    });

    // The requesting stage is always the last one in these fixtures.
    function savedReviewState(policy: IssueExecutionPolicy): IssueExecutionState {
      const requestingStageId = policy.stages[policy.stages.length - 1].id;
      return {
        ...changesRequestedAt(policy, [policy.stages[0].id]),
        currentStageId: requestingStageId,
        currentStageIndex: policy.stages.length - 1,
        sourceReviewCapture: {
          schema: 1,
          companyId: "55555555-5555-4555-8555-555555555555",
          issueId: "66666666-6666-4666-8666-666666666666",
          projectId: "77777777-7777-4777-8777-777777777777",
          repositoryId: "repo-1",
          workspaceId: "88888888-8888-4888-8888-888888888888",
          bindingRevision: 3,
          writerRunId: "99999999-9999-4999-8999-999999999999",
          stageId: requestingStageId,
          participantAgentId: ctoAgentId,
          candidateSha: "a".repeat(40),
          eventKey: "b".repeat(64),
        },
        reviewProgress: {
          stageId: requestingStageId,
          stalledRounds: 1,
          openFindingIds: [],
          requiredGateIds: [],
          creditedFindingIds: [],
          creditedGateIds: [],
          lastAssessment: null,
        },
        reviewEscalationAgentUsed: true,
      };
    }

    it("keeps saved review state when a done resubmit auto-skips the earlier stage back to the requesting stage", () => {
      const policy = makePolicy([
        { type: "review", participants: [{ type: "agent", agentId: qaAgentId }] },
        { type: "review", participants: [{ type: "agent", agentId: coderAgentId }] },
        { type: "approval", participants: [{ type: "user", userId: ctoUserId }] },
      ]);
      const saved = savedReviewState(policy);
      const result = resubmit(policy, saved, "done");

      expect(result.patch.status).toBe("in_review");
      expect(result.patch.assigneeUserId).toBe(ctoUserId);
      expect(result.patch.executionState).toMatchObject({
        status: "pending",
        currentStageId: policy.stages[2].id,
        currentParticipant: { type: "user", userId: ctoUserId },
        completedStageIds: [policy.stages[0].id, policy.stages[1].id],
        changesRequestedCount: 2,
        lastDecisionId: decisionId,
        lastDecisionOutcome: "changes_requested",
        sourceReviewCapture: saved.sourceReviewCapture,
        reviewProgress: saved.reviewProgress,
        reviewEscalationAgentUsed: true,
      });
    });

    it("keeps counters but not stage-scoped flags when the auto-skip lands on a different stage", () => {
      const policy = makePolicy([
        { type: "review", participants: [{ type: "agent", agentId: qaAgentId }] },
        { type: "review", participants: [{ type: "agent", agentId: coderAgentId }] },
        { type: "review", participants: [{ type: "agent", agentId: ctoAgentId }] },
        { type: "approval", participants: [{ type: "user", userId: ctoUserId }] },
      ]);
      const saved = savedReviewState(policy);
      const result = resubmit(policy, saved, "done");
      const state = result.patch.executionState as IssueExecutionState;

      expect(result.patch.assigneeAgentId).toBe(ctoAgentId);
      expect(state).toMatchObject({
        status: "pending",
        currentStageId: policy.stages[2].id,
        completedStageIds: [policy.stages[0].id, policy.stages[1].id],
        changesRequestedCount: 2,
        sourceReviewCapture: saved.sourceReviewCapture,
      });
      expect(state.reviewProgress).toBeUndefined();
      expect(state.reviewEscalationAgentUsed).toBeUndefined();
    });
  });

  describe("user participants", () => {
    it("handles user-type reviewer participant correctly", () => {
      const policy = makePolicy([
        { type: "review", participants: [{ type: "user", userId: boardUserId }] },
      ]);

      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_progress",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: null,
        },
        policy,
        requestedStatus: "done",
        requestedAssigneePatch: {},
        actor: { agentId: coderAgentId },
        commentBody: "Done",
      });

      expect(result.patch.status).toBe("in_review");
      expect(result.patch.assigneeAgentId).toBeNull();
      expect(result.patch.assigneeUserId).toBe(boardUserId);
    });
  });

  describe("policy edits while a stage is active", () => {
    it("clears the active execution state when its stage is removed from the policy", () => {
      const reviewAndApproval = twoStagePolicy();
      const approvalOnly = approvalOnlyPolicy();

      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: qaAgentId,
          assigneeUserId: null,
          executionPolicy: reviewAndApproval,
          executionState: {
            status: "pending",
            currentStageId: reviewAndApproval.stages[0].id,
            currentStageIndex: 0,
            currentStageType: "review",
            currentParticipant: { type: "agent", agentId: qaAgentId },
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: null,
          },
        },
        policy: approvalOnly,
        requestedStatus: undefined,
        requestedAssigneePatch: {},
        actor: { userId: boardUserId },
      });

      expect(result.patch).toMatchObject({
        status: "in_progress",
        assigneeAgentId: coderAgentId,
        assigneeUserId: null,
        executionState: null,
      });
    });

    it("reassigns the active stage when the current participant is removed", () => {
      const policy = makePolicy([
        {
          type: "review",
          participants: [
            { type: "agent", agentId: qaAgentId },
            { type: "agent", agentId: ctoAgentId },
          ],
        },
      ]);
      const updatedPolicy = makePolicy([
        {
          type: "review",
          participants: [{ type: "agent", agentId: ctoAgentId }],
        },
      ]);

      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: qaAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: {
            status: "pending",
            currentStageId: policy.stages[0].id,
            currentStageIndex: 0,
            currentStageType: "review",
            currentParticipant: { type: "agent", agentId: qaAgentId },
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: null,
          },
        },
        policy: {
          ...updatedPolicy,
          stages: [{ ...updatedPolicy.stages[0], id: policy.stages[0].id }],
        },
        requestedStatus: undefined,
        requestedAssigneePatch: {},
        actor: { userId: boardUserId },
      });

      expect(result.patch).toMatchObject({
        status: "in_review",
        assigneeAgentId: ctoAgentId,
        assigneeUserId: null,
        executionState: {
          status: "pending",
          currentStageId: policy.stages[0].id,
          currentStageType: "review",
          currentParticipant: { type: "agent", agentId: ctoAgentId },
          returnAssignee: { type: "agent", agentId: coderAgentId },
        },
      });
    });
  });

  describe("replacing executionPolicy mid-cycle must not let done skip a live review", () => {
    it("rejects done when a new executionPolicy regenerates the stage id during changes_requested", () => {
      const originalPolicy = twoStagePolicy();
      const replacementPolicy = twoStagePolicy();

      expect(() =>
        applyIssueExecutionPolicyTransition({
          issue: {
            status: "in_progress",
            assigneeAgentId: coderAgentId,
            assigneeUserId: null,
            executionPolicy: originalPolicy,
            executionState: {
              status: "changes_requested",
              currentStageId: originalPolicy.stages[0].id,
              currentStageIndex: 0,
              currentStageType: "review",
              currentParticipant: { type: "agent", agentId: qaAgentId },
              returnAssignee: { type: "agent", agentId: coderAgentId },
              completedStageIds: [],
              lastDecisionId: null,
              lastDecisionOutcome: "changes_requested",
            },
          },
          // A brand-new policy object has freshly generated stage ids, so the
          // stored currentStageId from the live review no longer resolves.
          policy: replacementPolicy,
          requestedStatus: "done",
          requestedAssigneePatch: {},
          actor: { agentId: coderAgentId },
        }),
      ).toThrow(expect.objectContaining({ status: 422, details: { code: "unexecuted_review_stage" } }));
    });

    it("rejects done when a new executionPolicy regenerates the stage id during a pending review", () => {
      const originalPolicy = twoStagePolicy();
      const replacementPolicy = twoStagePolicy();

      expect(() =>
        applyIssueExecutionPolicyTransition({
          issue: {
            status: "in_review",
            assigneeAgentId: qaAgentId,
            assigneeUserId: null,
            executionPolicy: originalPolicy,
            executionState: {
              status: "pending",
              currentStageId: originalPolicy.stages[0].id,
              currentStageIndex: 0,
              currentStageType: "review",
              currentParticipant: { type: "agent", agentId: qaAgentId },
              returnAssignee: { type: "agent", agentId: coderAgentId },
              completedStageIds: [],
              lastDecisionId: null,
              lastDecisionOutcome: null,
            },
          },
          policy: replacementPolicy,
          requestedStatus: "done",
          requestedAssigneePatch: {},
          actor: { agentId: qaAgentId },
        }),
      ).toThrow(expect.objectContaining({ status: 422, details: { code: "unexecuted_review_stage" } }));
    });

    it("lets a board cancellation through: the live cycle is abandoned, not claimed complete", () => {
      const originalPolicy = twoStagePolicy();
      const replacementPolicy = twoStagePolicy();

      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: qaAgentId,
          assigneeUserId: null,
          executionPolicy: originalPolicy,
          executionState: {
            status: "pending",
            currentStageId: originalPolicy.stages[0].id,
            currentStageIndex: 0,
            currentStageType: "review",
            currentParticipant: { type: "agent", agentId: qaAgentId },
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: null,
          },
        },
        policy: replacementPolicy,
        requestedStatus: "cancelled",
        requestedAssigneePatch: {},
        actor: { agentId: qaAgentId },
      });

      // The orphaned cycle is cleared; the requested `cancelled` itself is
      // applied by the caller, so the transition emits no status override.
      expect(result.patch).toEqual({ executionState: null });
    });

    it("lets a routine non-done status change through on the same abandon-and-clear path", () => {
      const originalPolicy = twoStagePolicy();
      const replacementPolicy = twoStagePolicy();

      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: qaAgentId,
          assigneeUserId: null,
          executionPolicy: originalPolicy,
          executionState: {
            status: "pending",
            currentStageId: originalPolicy.stages[0].id,
            currentStageIndex: 0,
            currentStageType: "review",
            currentParticipant: { type: "agent", agentId: qaAgentId },
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: null,
          },
        },
        policy: replacementPolicy,
        requestedStatus: "blocked",
        requestedAssigneePatch: {},
        actor: { agentId: qaAgentId },
      });

      expect(result.patch).toEqual({ executionState: null });
    });

    it("still allows a bare status: done to route to the stored reviewer when the policy is unchanged", () => {
      const policy = twoStagePolicy();
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_progress",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: {
            status: "changes_requested",
            currentStageId: policy.stages[0].id,
            currentStageIndex: 0,
            currentStageType: "review",
            currentParticipant: { type: "agent", agentId: qaAgentId },
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: "changes_requested",
          },
        },
        policy,
        requestedStatus: "done",
        requestedAssigneePatch: {},
        actor: { agentId: coderAgentId },
      });

      expect(result.patch).toMatchObject({
        status: "in_review",
        assigneeAgentId: qaAgentId,
      });
    });

    it("still allows a policy edit with no requested status to clear the orphaned stage and return to the executor", () => {
      const originalPolicy = twoStagePolicy();
      const replacementPolicy = twoStagePolicy();

      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: qaAgentId,
          assigneeUserId: null,
          executionPolicy: originalPolicy,
          executionState: {
            status: "pending",
            currentStageId: originalPolicy.stages[0].id,
            currentStageIndex: 0,
            currentStageType: "review",
            currentParticipant: { type: "agent", agentId: qaAgentId },
            returnAssignee: { type: "agent", agentId: coderAgentId },
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: null,
          },
        },
        policy: replacementPolicy,
        requestedStatus: undefined,
        requestedAssigneePatch: {},
        actor: { agentId: qaAgentId },
      });

      expect(result.patch).toMatchObject({
        status: "in_progress",
        assigneeAgentId: coderAgentId,
        executionState: null,
      });
    });
  });

  describe("monitor policy", () => {
    it("schedules a one-shot monitor on an active agent-owned issue", () => {
      const policy = normalizeIssueExecutionPolicy({
        stages: [],
        monitor: {
          nextCheckAt: "2026-04-11T12:30:00.000Z",
          notes: "Check deployment",
          scheduledBy: "board",
        },
      })!;

      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_progress",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: null,
          executionState: null,
          monitorAttemptCount: 0,
          monitorNextCheckAt: null,
          monitorLastTriggeredAt: null,
          monitorNotes: null,
          monitorScheduledBy: null,
        },
        policy,
        previousPolicy: null,
        requestedAssigneePatch: {},
        actor: { userId: boardUserId },
        monitorExplicitlyUpdated: true,
      });

      expect(result.patch.monitorNextCheckAt).toEqual(new Date("2026-04-11T12:30:00.000Z"));
      expect(result.patch.monitorScheduledBy).toBe("board");
      expect(result.patch.executionState).toMatchObject({
        status: "idle",
        monitor: {
          status: "scheduled",
          nextCheckAt: "2026-04-11T12:30:00.000Z",
          notes: "Check deployment",
          scheduledBy: "board",
        },
      });
    });

    it("auto-clears a scheduled monitor when the issue moves to done", () => {
      const policy = normalizeIssueExecutionPolicy({
        stages: [],
        monitor: {
          nextCheckAt: "2026-04-11T12:30:00.000Z",
          notes: "Check deployment",
          scheduledBy: "assignee",
        },
      })!;

      const result = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_progress",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: {
            status: "idle",
            currentStageId: null,
            currentStageIndex: null,
            currentStageType: null,
            currentParticipant: null,
            returnAssignee: null,
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: null,
            monitor: {
              status: "scheduled",
              nextCheckAt: "2026-04-11T12:30:00.000Z",
              lastTriggeredAt: null,
              attemptCount: 0,
              notes: "Check deployment",
              scheduledBy: "assignee",
              clearedAt: null,
              clearReason: null,
            },
          },
          monitorAttemptCount: 0,
          monitorNextCheckAt: new Date("2026-04-11T12:30:00.000Z"),
          monitorLastTriggeredAt: null,
          monitorNotes: "Check deployment",
          monitorScheduledBy: "assignee",
        },
        policy,
        previousPolicy: policy,
        requestedStatus: "done",
        requestedAssigneePatch: {},
        actor: { agentId: coderAgentId },
      });

      expect(result.patch.executionPolicy).toBeNull();
      expect(result.patch.monitorNextCheckAt).toBeNull();
      expect(result.patch.executionState).toMatchObject({
        monitor: {
          status: "cleared",
          clearReason: "done",
        },
      });
    });

    it("rejects explicitly scheduling a monitor on an invalid issue state", () => {
      const policy = normalizeIssueExecutionPolicy({
        stages: [],
        monitor: {
          nextCheckAt: "2026-04-11T12:30:00.000Z",
          notes: "Check deployment",
        },
      })!;

      expect(() =>
        applyIssueExecutionPolicyTransition({
          issue: {
            status: "blocked",
            assigneeAgentId: coderAgentId,
            assigneeUserId: null,
            executionPolicy: null,
            executionState: null,
          },
          policy,
          previousPolicy: null,
          requestedAssigneePatch: {},
          actor: { agentId: coderAgentId },
          monitorExplicitlyUpdated: true,
        }),
      ).toThrow("Monitor can only be scheduled");
    });

    it("rejects explicitly re-arming a monitor after max attempts are exhausted", () => {
      const policy = normalizeIssueExecutionPolicy({
        stages: [],
        monitor: {
          nextCheckAt: "2099-04-11T12:30:00.000Z",
          maxAttempts: 1,
          scheduledBy: "assignee",
        },
      })!;

      expect(() =>
        applyIssueExecutionPolicyTransition({
          issue: {
            status: "in_review",
            assigneeAgentId: coderAgentId,
            assigneeUserId: null,
            executionPolicy: null,
            executionState: null,
            monitorAttemptCount: 1,
            monitorNextCheckAt: null,
            monitorLastTriggeredAt: null,
            monitorNotes: null,
            monitorScheduledBy: "assignee",
          },
          policy,
          previousPolicy: null,
          requestedAssigneePatch: {},
          actor: { agentId: coderAgentId },
          monitorExplicitlyUpdated: true,
        }),
      ).toThrow("Monitor bounds are already exhausted");
    });
  });
});

describe("review round circuit breaker", () => {
  const policy = reviewOnlyPolicy();
  const reviewStageId = policy.stages[0].id;

  function reviewPendingIssue(overrides: Record<string, unknown> = {}, stateOverrides: Record<string, unknown> = {}) {
    return {
      status: "in_review",
      assigneeAgentId: qaAgentId,
      assigneeUserId: null,
      responsibleUserId: boardUserId,
      executionPolicy: policy,
      executionState: {
        status: "pending",
        currentStageId: reviewStageId,
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: qaAgentId },
        returnAssignee: { type: "agent", agentId: coderAgentId },
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
        ...stateOverrides,
      },
      ...overrides,
    };
  }

  it("counts agent-initiated changes-requested rounds on the hand-back", () => {
    const result = applyIssueExecutionPolicyTransition({
      issue: reviewPendingIssue(),
      policy,
      requestedStatus: "in_progress",
      requestedAssigneePatch: {},
      actor: { agentId: qaAgentId },
      commentBody: "Round one feedback",
    });

    expect(result.patch.status).toBe("in_progress");
    expect(result.patch.assigneeAgentId).toBe(coderAgentId);
    expect(result.patch.executionState).toMatchObject({
      status: "changes_requested",
      changesRequestedCount: 1,
    });
  });

  it("carries the round count through the executor's resubmission", () => {
    const result = applyIssueExecutionPolicyTransition({
      issue: {
        status: "in_progress",
        assigneeAgentId: coderAgentId,
        assigneeUserId: null,
        responsibleUserId: boardUserId,
        executionPolicy: policy,
        executionState: {
          status: "changes_requested",
          currentStageId: reviewStageId,
          currentStageIndex: 0,
          currentStageType: "review",
          currentParticipant: { type: "agent", agentId: qaAgentId },
          returnAssignee: { type: "agent", agentId: coderAgentId },
          completedStageIds: [],
          lastDecisionId: null,
          lastDecisionOutcome: "changes_requested",
          changesRequestedCount: 2,
        },
      },
      policy,
      requestedStatus: "done",
      requestedAssigneePatch: {},
      actor: { agentId: coderAgentId },
      commentBody: "Addressed round two",
    });

    expect(result.patch.status).toBe("in_review");
    expect(result.patch.executionState).toMatchObject({
      status: "pending",
      changesRequestedCount: 2,
    });
  });

  it("escalates the pending stage to the responsible human at the round cap", () => {
    const result = applyIssueExecutionPolicyTransition({
      issue: reviewPendingIssue({}, { changesRequestedCount: 2 }),
      policy,
      requestedStatus: "in_progress",
      requestedAssigneePatch: {},
      actor: { agentId: qaAgentId },
      commentBody: "Round three feedback — still not converging",
    });

    // The decision is still recorded, but the stage stays pending with the
    // responsible human as participant instead of bouncing to the executor.
    expect(result.decision).toMatchObject({ outcome: "changes_requested" });
    expect(result.patch.status).toBe("in_review");
    expect(result.patch.assigneeAgentId).toBeNull();
    expect(result.patch.assigneeUserId).toBe(boardUserId);
    expect(result.patch.executionState).toMatchObject({
      status: "pending",
      currentStageId: reviewStageId,
      currentParticipant: { type: "user", userId: boardUserId },
      changesRequestedCount: 3,
    });
  });

  it("keeps the escalated hold sticky across unrelated transitions", () => {
    const result = applyIssueExecutionPolicyTransition({
      issue: reviewPendingIssue(
        { assigneeAgentId: null, assigneeUserId: boardUserId },
        {
          currentParticipant: { type: "user", userId: boardUserId },
          changesRequestedCount: 3,
        },
      ),
      policy,
      requestedAssigneePatch: {},
      actor: { agentId: coderAgentId },
    });

    expect(result.patch.executionState).toBeUndefined();
    expect(result.patch.assigneeAgentId).toBeUndefined();
  });

  it("rejects a non-escalated actor advancing the stage during the hold", () => {
    expect(() =>
      applyIssueExecutionPolicyTransition({
        issue: reviewPendingIssue(
          { assigneeAgentId: null, assigneeUserId: boardUserId },
          {
            currentParticipant: { type: "user", userId: boardUserId },
            changesRequestedCount: 3,
          },
        ),
        policy,
        requestedStatus: "done",
        requestedAssigneePatch: {},
        actor: { agentId: qaAgentId },
        commentBody: "Agent trying to close it anyway",
      }),
    ).toThrow("Only the escalated reviewer can advance the current execution stage");
  });

  it("rejects a non-escalated actor reassigning the issue during the hold", () => {
    expect(() =>
      applyIssueExecutionPolicyTransition({
        issue: reviewPendingIssue(
          { assigneeAgentId: null, assigneeUserId: boardUserId },
          {
            currentParticipant: { type: "user", userId: boardUserId },
            changesRequestedCount: 3,
          },
        ),
        policy,
        requestedAssigneePatch: { assigneeAgentId: coderAgentId },
        actor: { agentId: coderAgentId },
      }),
    ).toThrow("Only the escalated reviewer can advance the current execution stage");
  });

  it("re-asserts the hold when the assignee has drifted away from the escalated human", () => {
    const result = applyIssueExecutionPolicyTransition({
      issue: reviewPendingIssue(
        // Assignee drifted back to the agent reviewer while the state still
        // records the escalated human as participant.
        { assigneeAgentId: qaAgentId, assigneeUserId: null },
        {
          currentParticipant: { type: "user", userId: boardUserId },
          changesRequestedCount: 3,
        },
      ),
      policy,
      requestedAssigneePatch: {},
      actor: { agentId: coderAgentId },
    });

    expect(result.patch.status).toBe("in_review");
    expect(result.patch.assigneeAgentId).toBeNull();
    expect(result.patch.assigneeUserId).toBe(boardUserId);
    expect(result.patch.executionState).toMatchObject({
      status: "pending",
      currentParticipant: { type: "user", userId: boardUserId },
      changesRequestedCount: 3,
    });
  });

  it("resets the counter when the escalated human requests changes", () => {
    const result = applyIssueExecutionPolicyTransition({
      issue: reviewPendingIssue(
        { assigneeAgentId: null, assigneeUserId: boardUserId },
        {
          currentParticipant: { type: "user", userId: boardUserId },
          changesRequestedCount: 3,
        },
      ),
      policy,
      requestedStatus: "in_progress",
      requestedAssigneePatch: {},
      actor: { userId: boardUserId },
      commentBody: "Human direction: do X instead",
    });

    expect(result.patch.status).toBe("in_progress");
    expect(result.patch.assigneeAgentId).toBe(coderAgentId);
    expect(result.patch.executionState).toMatchObject({
      status: "changes_requested",
      changesRequestedCount: 0,
    });
  });

  it("lets the escalated human approve the stage", () => {
    const result = applyIssueExecutionPolicyTransition({
      issue: reviewPendingIssue(
        { assigneeAgentId: null, assigneeUserId: boardUserId },
        {
          currentParticipant: { type: "user", userId: boardUserId },
          changesRequestedCount: 3,
        },
      ),
      policy,
      requestedStatus: "done",
      requestedAssigneePatch: {},
      actor: { userId: boardUserId },
      commentBody: "Good enough — shipping",
    });

    expect(result.decision).toMatchObject({ outcome: "approved" });
    expect(result.patch.executionState).toMatchObject({
      status: "completed",
      changesRequestedCount: 0,
    });
  });

  it("keeps handing back to the executor when no responsible human exists", () => {
    const result = applyIssueExecutionPolicyTransition({
      issue: reviewPendingIssue({ responsibleUserId: null }, { changesRequestedCount: 9 }),
      policy,
      requestedStatus: "in_progress",
      requestedAssigneePatch: {},
      actor: { agentId: qaAgentId },
      commentBody: "Round ten feedback",
    });

    expect(result.patch.status).toBe("in_progress");
    expect(result.patch.assigneeAgentId).toBe(coderAgentId);
    expect(result.patch.executionState).toMatchObject({
      status: "changes_requested",
      changesRequestedCount: 10,
    });
  });

  it("honors a policy maxReviewRounds override", () => {
    const strictPolicy = normalizeIssueExecutionPolicy({
      stages: [{ type: "review", participants: [{ type: "agent", agentId: qaAgentId }] }],
      maxReviewRounds: 1,
    })!;
    const stageId = strictPolicy.stages[0].id;

    const result = applyIssueExecutionPolicyTransition({
      issue: {
        status: "in_review",
        assigneeAgentId: qaAgentId,
        assigneeUserId: null,
        responsibleUserId: boardUserId,
        executionPolicy: strictPolicy,
        executionState: {
          status: "pending",
          currentStageId: stageId,
          currentStageIndex: 0,
          currentStageType: "review",
          currentParticipant: { type: "agent", agentId: qaAgentId },
          returnAssignee: { type: "agent", agentId: coderAgentId },
          completedStageIds: [],
          lastDecisionId: null,
          lastDecisionOutcome: null,
        },
      },
      policy: strictPolicy,
      requestedStatus: "in_progress",
      requestedAssigneePatch: {},
      actor: { agentId: qaAgentId },
      commentBody: "First and only agent round",
    });

    expect(result.patch.assigneeUserId).toBe(boardUserId);
    expect(result.patch.executionState).toMatchObject({
      status: "pending",
      currentParticipant: { type: "user", userId: boardUserId },
      changesRequestedCount: 1,
    });
  });

  describe("after the escalated human decides", () => {
    const humanHold = () => reviewPendingIssue(
      { assigneeAgentId: null, assigneeUserId: boardUserId },
      { currentParticipant: { type: "user", userId: boardUserId }, changesRequestedCount: 3 },
    );

    it("returns the stage to its configured reviewer when the human requests changes", () => {
      const decided = applyIssueExecutionPolicyTransition({
        issue: humanHold(),
        policy,
        requestedStatus: "in_progress",
        requestedAssigneePatch: {},
        actor: { userId: boardUserId },
        commentBody: "Human direction: do X instead",
      });
      // The human is no longer recorded as the stage's reviewer.
      expect(decided.patch.executionState).toMatchObject({
        status: "changes_requested",
        currentParticipant: { type: "agent", agentId: qaAgentId },
        changesRequestedCount: 0,
      });

      const resubmitted = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_progress",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          responsibleUserId: boardUserId,
          executionPolicy: policy,
          executionState: decided.patch.executionState as Record<string, unknown>,
        },
        policy,
        requestedStatus: "in_review",
        requestedAssigneePatch: {},
        actor: { agentId: coderAgentId },
        commentBody: "Did X",
      });
      expect(resubmitted.patch.status).toBe("in_review");
      expect(resubmitted.patch.assigneeAgentId).toBe(qaAgentId);
      expect(resubmitted.patch.assigneeUserId).toBeNull();
      expect(resubmitted.patch.executionState).toMatchObject({
        status: "pending",
        currentParticipant: { type: "agent", agentId: qaAgentId },
        changesRequestedCount: 0,
      });
    });

    it("does not park the next submission on the human when the stage's only reviewer is the executor", () => {
      // No other reviewer is eligible, so the human stays recorded; the submission must still not return to them.
      const soloPolicy = normalizeIssueExecutionPolicy({
        stages: [{ type: "review", participants: [{ type: "agent", agentId: coderAgentId }] }],
      })!;
      const hold = {
        ...reviewPendingIssue(
          { assigneeAgentId: null, assigneeUserId: boardUserId },
          { currentStageId: soloPolicy.stages[0].id, currentParticipant: { type: "user", userId: boardUserId }, changesRequestedCount: 3 },
        ),
        executionPolicy: soloPolicy,
      };
      const decided = applyIssueExecutionPolicyTransition({
        issue: hold, policy: soloPolicy, requestedStatus: "in_progress", requestedAssigneePatch: {},
        actor: { userId: boardUserId }, commentBody: "Human direction",
      });
      expect(decided.patch.executionState).toMatchObject({ status: "changes_requested", currentParticipant: null });
      // It is handled like a first submission to a stage with no eligible reviewer, for either requested status.
      const submit = (executionState: Record<string, unknown> | null, requestedStatus: string) => () => applyIssueExecutionPolicyTransition({
        issue: { status: "in_progress", assigneeAgentId: coderAgentId, assigneeUserId: null, responsibleUserId: boardUserId,
          executionPolicy: soloPolicy, executionState },
        policy: soloPolicy, requestedStatus, requestedAssigneePatch: {},
        actor: { agentId: coderAgentId }, commentBody: "Did X",
      });
      const afterHuman = decided.patch.executionState as Record<string, unknown>;
      expect(submit(afterHuman, "in_review")).toThrow("No eligible review participant is configured for this issue");
      expect(submit(null, "in_review")).toThrow("No eligible review participant is configured for this issue");
      const closed = submit(afterHuman, "done")();
      expect(closed.patch.assigneeUserId ?? null).toBeNull();
      expect(closed.patch.status).not.toBe("in_review");
    });

    it("does not park the next unrelated update on the human again", () => {
      const decided = applyIssueExecutionPolicyTransition({
        issue: humanHold(),
        policy,
        requestedStatus: "in_progress",
        requestedAssigneePatch: {},
        actor: { userId: boardUserId },
        commentBody: "Human direction: do X instead",
      });
      const unrelated = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_progress",
          assigneeAgentId: coderAgentId,
          assigneeUserId: null,
          responsibleUserId: boardUserId,
          executionPolicy: policy,
          executionState: decided.patch.executionState as Record<string, unknown>,
        },
        policy,
        requestedAssigneePatch: {},
        actor: { agentId: coderAgentId },
      });
      expect(unrelated.patch.assigneeUserId).toBeUndefined();
      expect(unrelated.patch.status).toBeUndefined();
    });
  });

  describe("optional escalation agent", () => {
    const escalationPolicy = normalizeIssueExecutionPolicy({
      stages: [{ type: "review", participants: [{ type: "agent", agentId: qaAgentId }] }],
      reviewEscalationAgentId: ctoAgentId,
    })!;
    const stageId = escalationPolicy.stages[0].id;
    const pending = (overrides: Record<string, unknown> = {}, stateOverrides: Record<string, unknown> = {}) => ({
      ...reviewPendingIssue(overrides, { currentStageId: stageId, ...stateOverrides }),
      executionPolicy: escalationPolicy,
    });
    const agentHold = (stateOverrides: Record<string, unknown> = {}) => pending(
      { assigneeAgentId: ctoAgentId },
      { currentParticipant: { type: "agent", agentId: ctoAgentId }, changesRequestedCount: 3, reviewEscalationAgentUsed: true, ...stateOverrides },
    );

    it("keeps the setting through policy normalization and leaves it off by default", () => {
      expect(escalationPolicy.reviewEscalationAgentId).toBe(ctoAgentId);
      expect(policy.reviewEscalationAgentId).toBeUndefined();
    });

    it("escalates to the named agent first at the round cap", () => {
      const result = applyIssueExecutionPolicyTransition({
        issue: pending({}, { changesRequestedCount: 2 }),
        policy: escalationPolicy,
        reviewEscalationAgentId: ctoAgentId,
        requestedStatus: "in_progress",
        requestedAssigneePatch: {},
        actor: { agentId: qaAgentId },
        commentBody: "Round three feedback",
      });
      expect(result.decision).toMatchObject({ outcome: "changes_requested" });
      expect(result.patch.status).toBe("in_review");
      expect(result.patch.assigneeAgentId).toBe(ctoAgentId);
      expect(result.patch.assigneeUserId).toBeNull();
      expect(result.patch.executionState).toMatchObject({
        status: "pending",
        currentParticipant: { type: "agent", agentId: ctoAgentId },
        changesRequestedCount: 3,
        reviewEscalationAgentUsed: true,
      });
    });

    it("keeps the escalation agent's hold across unrelated updates and rejects other actors", () => {
      const unrelated = applyIssueExecutionPolicyTransition({
        issue: agentHold(),
        policy: escalationPolicy,
        requestedAssigneePatch: {},
        actor: { agentId: coderAgentId },
      });
      expect(unrelated.patch.executionState).toBeUndefined();
      expect(unrelated.patch.assigneeAgentId).toBeUndefined();
      expect(() => applyIssueExecutionPolicyTransition({
        issue: agentHold(),
        policy: escalationPolicy,
        requestedStatus: "done",
        requestedAssigneePatch: {},
        actor: { agentId: qaAgentId },
        commentBody: "Closing it anyway",
      })).toThrow("Only the escalated reviewer can advance the current execution stage");
    });

    it("lets the escalation agent approve the stage", () => {
      const result = applyIssueExecutionPolicyTransition({
        issue: agentHold(),
        policy: escalationPolicy,
        requestedStatus: "done",
        requestedAssigneePatch: {},
        actor: { agentId: ctoAgentId },
        commentBody: "Settled: good enough",
      });
      expect(result.decision).toMatchObject({ outcome: "approved" });
      expect(result.patch.executionState).toMatchObject({ status: "completed" });
    });

    it("sends the escalation agent's changes back to the executor, then to the configured reviewer", () => {
      const decided = applyIssueExecutionPolicyTransition({
        issue: agentHold(),
        policy: escalationPolicy,
        requestedStatus: "in_progress",
        requestedAssigneePatch: {},
        actor: { agentId: ctoAgentId },
        commentBody: "Do it this way",
      });
      expect(decided.patch.status).toBe("in_progress");
      expect(decided.patch.assigneeAgentId).toBe(coderAgentId);
      expect(decided.patch.executionState).toMatchObject({
        status: "changes_requested",
        currentParticipant: { type: "agent", agentId: qaAgentId },
        reviewEscalationAgentUsed: true,
        // The reviewer gets a fresh set of rounds after the escalation agent's ruling.
        changesRequestedCount: 0,
      });
    });

    it("gives the reviewer fresh rounds after the escalation agent rules, then goes to the human at the next cap", () => {
      const step = (issue: Record<string, unknown>, actorAgentId: string, requestedStatus: string, commentBody: string) => {
        const result = applyIssueExecutionPolicyTransition({
          issue: issue as never, policy: escalationPolicy, reviewEscalationAgentId: ctoAgentId,
          requestedStatus, requestedAssigneePatch: {}, actor: { agentId: actorAgentId }, commentBody,
        });
        return { result, issue: { ...issue, ...result.patch } };
      };
      // Reviewer rejects three times; the third reaches the cap and goes to the escalation agent.
      let current: Record<string, unknown> = pending();
      for (const round of [1, 2]) {
        current = step(current, qaAgentId, "in_progress", `Round ${round}`).issue;
        current = step(current, coderAgentId, "in_review", `Fix ${round}`).issue;
      }
      current = step(current, qaAgentId, "in_progress", "Round 3").issue;
      expect(current.assigneeAgentId).toBe(ctoAgentId);
      // The escalation agent requests changes; the executor resubmits to the configured reviewer.
      current = step(current, ctoAgentId, "in_progress", "Do it this way").issue;
      expect(current.assigneeAgentId).toBe(coderAgentId);
      current = step(current, coderAgentId, "in_review", "Did it that way").issue;
      expect(current.assigneeAgentId).toBe(qaAgentId);
      // One more rejection returns to the executor, not the human.
      current = step(current, qaAgentId, "in_progress", "One more thing").issue;
      expect(current.status).toBe("in_progress");
      expect(current.assigneeAgentId).toBe(coderAgentId);
      expect(current.assigneeUserId ?? null).toBeNull();
      // Two more rejections reach the cap again; the agent was used, so the human gets it.
      for (const round of [2, 3]) {
        current = step(current, coderAgentId, "in_review", `Fix again ${round}`).issue;
        current = step(current, qaAgentId, "in_progress", `Again ${round}`).issue;
      }
      expect(current.status).toBe("in_review");
      expect(current.assigneeUserId).toBe(boardUserId);
    });

    it.each([
      { name: "is resolved to none (missing, paused, terminated, or disabled for the task)", resolved: null },
      { name: "was not resolved by the caller", resolved: undefined },
    ])("falls back to the human when the escalation agent $name", ({ resolved }) => {
      const result = applyIssueExecutionPolicyTransition({
        issue: pending({}, { changesRequestedCount: 2 }),
        policy: escalationPolicy,
        reviewEscalationAgentId: resolved,
        requestedStatus: "in_progress",
        requestedAssigneePatch: {},
        actor: { agentId: qaAgentId },
        commentBody: "Round three feedback",
      });
      expect(result.patch.assigneeAgentId).toBeNull();
      expect(result.patch.assigneeUserId).toBe(boardUserId);
      expect(result.patch.executionState).toMatchObject({ currentParticipant: { type: "user", userId: boardUserId } });
      expect((result.patch.executionState as { reviewEscalationAgentUsed?: boolean }).reviewEscalationAgentUsed ?? false).toBe(false);
    });

    it("goes straight to the human when the escalation agent is already a configured reviewer of the stage", () => {
      const sharedPolicy = normalizeIssueExecutionPolicy({
        stages: [{ type: "review", participants: [{ type: "agent", agentId: qaAgentId }, { type: "agent", agentId: ctoAgentId }] }],
        reviewEscalationAgentId: ctoAgentId,
      })!;
      const result = applyIssueExecutionPolicyTransition({
        issue: { ...reviewPendingIssue({}, { currentStageId: sharedPolicy.stages[0].id, changesRequestedCount: 2 }), executionPolicy: sharedPolicy },
        policy: sharedPolicy,
        reviewEscalationAgentId: ctoAgentId,
        requestedStatus: "in_progress",
        requestedAssigneePatch: {},
        actor: { agentId: qaAgentId },
        commentBody: "Round three feedback",
      });
      expect(result.patch.assigneeUserId).toBe(boardUserId);
    });

    it("falls back to the human when the round cap is hit again after the agent was used", () => {
      const result = applyIssueExecutionPolicyTransition({
        issue: pending({}, { changesRequestedCount: 4, reviewEscalationAgentUsed: true }),
        policy: escalationPolicy,
        requestedStatus: "in_progress",
        requestedAssigneePatch: {},
        actor: { agentId: qaAgentId },
        commentBody: "Still not converging",
      });
      expect(result.patch.status).toBe("in_review");
      expect(result.patch.assigneeAgentId).toBeNull();
      expect(result.patch.assigneeUserId).toBe(boardUserId);
      expect(result.patch.executionState).toMatchObject({
        status: "pending",
        currentParticipant: { type: "user", userId: boardUserId },
      });
    });

    it("clears the used flag when a human decides, so the next cycle can use the agent again", () => {
      const result = applyIssueExecutionPolicyTransition({
        issue: pending(
          { assigneeAgentId: null, assigneeUserId: boardUserId },
          { currentParticipant: { type: "user", userId: boardUserId }, changesRequestedCount: 5, reviewEscalationAgentUsed: true },
        ),
        policy: escalationPolicy,
        requestedStatus: "in_progress",
        requestedAssigneePatch: {},
        actor: { userId: boardUserId },
        commentBody: "Human direction",
      });
      expect(result.patch.executionState).toMatchObject({ status: "changes_requested", changesRequestedCount: 0 });
      expect((result.patch.executionState as { reviewEscalationAgentUsed?: boolean }).reviewEscalationAgentUsed ?? false).toBe(false);
    });

    it.each([
      { name: "the reviewer who hit the cap", actor: ctoAgentId, participant: ctoAgentId, returnAssignee: coderAgentId },
      { name: "the executor whose work is under review", actor: qaAgentId, participant: qaAgentId, returnAssignee: ctoAgentId },
    ])("goes straight to the human when the escalation agent is $name", ({ actor, participant, returnAssignee }) => {
      const selfPolicy = normalizeIssueExecutionPolicy({
        stages: [{ type: "review", participants: [{ type: "agent", agentId: participant }] }],
        reviewEscalationAgentId: ctoAgentId,
      })!;
      const result = applyIssueExecutionPolicyTransition({
        issue: {
          ...reviewPendingIssue({ assigneeAgentId: participant }, {
            currentStageId: selfPolicy.stages[0].id,
            currentParticipant: { type: "agent", agentId: participant },
            returnAssignee: { type: "agent", agentId: returnAssignee },
            changesRequestedCount: 2,
          }),
          executionPolicy: selfPolicy,
        },
        policy: selfPolicy,
        requestedStatus: "in_progress",
        requestedAssigneePatch: {},
        actor: { agentId: actor },
        commentBody: "Round three feedback",
      });
      expect(result.patch.assigneeUserId).toBe(boardUserId);
      expect(result.patch.executionState).toMatchObject({ currentParticipant: { type: "user", userId: boardUserId } });
    });
  });

  it("validates expectedExecutionStageId and expectedExecutionStageAttemptId against the pending stage, round, and active participant", () => {
    const stage1Id = "11111111-1111-4111-8111-111111111111";
    const stage2Id = "22222222-2222-4222-8222-222222222222";
    const attempt1Id = "33333333-3333-4333-8333-333333333333";
    const attempt2Id = "44444444-4444-4444-8444-444444444444";
    const pendingState = {
      status: "pending",
      currentStageId: stage1Id,
      currentStageAttemptId: attempt1Id,
      currentStageIndex: 0,
      currentStageType: "approval",
      currentParticipant: { type: "user", agentId: null, userId: boardUserId },
      returnAssignee: { type: "agent", agentId: coderAgentId, userId: null },
      reviewRequest: null,
      completedStageIds: [],
      lastDecisionId: null,
      lastDecisionOutcome: null,
    };

    expect(() =>
      assertExpectedExecutionStageMatch({
        executionState: pendingState,
        expectedStageId: stage1Id,
        expectedStageAttemptId: attempt1Id,
        actor: { userId: boardUserId },
      }),
    ).not.toThrow();

    expect(() =>
      assertExpectedExecutionStageMatch({
        executionState: { ...pendingState, currentStageAttemptId: undefined },
        expectedStageId: stage1Id,
        expectedStageAttemptId: null,
        actor: { userId: boardUserId },
      }),
    ).not.toThrow();

    expect(() =>
      assertExpectedExecutionStageMatch({
        executionState: pendingState,
        expectedStageId: stage1Id,
        expectedStageAttemptId: attempt2Id,
        actor: { userId: boardUserId },
      }),
    ).toThrow(/stage has changed/i);

    expect(() =>
      assertExpectedExecutionStageMatch({
        executionState: pendingState,
        expectedStageId: stage1Id,
        expectedStageAttemptId: null,
        actor: { userId: boardUserId },
      }),
    ).toThrow(/stage has changed/i);

    expect(() =>
      assertExpectedExecutionStageMatch({
        executionState: pendingState,
        expectedStageId: stage2Id,
        actor: { userId: boardUserId },
      }),
    ).toThrow(/stage has changed/i);

    expect(() =>
      assertExpectedExecutionStageMatch({
        executionState: { ...pendingState, status: "completed" },
        expectedStageId: stage1Id,
        actor: { userId: boardUserId },
      }),
    ).toThrow(/stage has changed/i);

    expect(() =>
      assertExpectedExecutionStageMatch({
        executionState: pendingState,
        expectedStageId: stage1Id,
        actor: { userId: ctoUserId },
      }),
    ).toThrow(/no longer the active reviewer or approver/i);
  });

  it("rotates currentStageAttemptId when a stage is resubmitted after requesting changes", () => {
    const policy = normalizeIssueExecutionPolicy({
      stages: [
        {
          id: "11111111-1111-4111-8111-111111111111",
          type: "approval",
          participants: [{ type: "user", userId: boardUserId }],
        },
      ],
    })!;

    const round1 = applyIssueExecutionPolicyTransition({
      issue: { status: "in_progress", assigneeAgentId: coderAgentId, assigneeUserId: null },
      policy,
      requestedStatus: "done",
      requestedAssigneePatch: {},
      actor: { agentId: coderAgentId },
    });
    const round1State = round1.patch.executionState as IssueExecutionState;
    expect(round1State.currentStageAttemptId).toMatch(/^[0-9a-f-]{36}$/i);

    const requestedChanges = applyIssueExecutionPolicyTransition({
      issue: {
        status: "in_review",
        assigneeAgentId: null,
        assigneeUserId: boardUserId,
        executionState: round1State,
      },
      policy,
      requestedStatus: "in_progress",
      requestedAssigneePatch: {},
      actor: { userId: boardUserId },
      commentBody: "Please update copy.",
    });
    const changesState = requestedChanges.patch.executionState as IssueExecutionState;
    expect(changesState.status).toBe("changes_requested");
    expect(changesState.currentStageAttemptId).toBeNull();

    const round2 = applyIssueExecutionPolicyTransition({
      issue: {
        status: "in_progress",
        assigneeAgentId: coderAgentId,
        assigneeUserId: null,
        executionState: changesState,
      },
      policy,
      requestedStatus: "done",
      requestedAssigneePatch: {},
      actor: { agentId: coderAgentId },
    });
    const round2State = round2.patch.executionState as IssueExecutionState;
    expect(round2State.status).toBe("pending");
    expect(round2State.currentStageId).toBe(round1State.currentStageId);
    expect(round2State.currentStageAttemptId).toMatch(/^[0-9a-f-]{36}$/i);
    expect(round2State.currentStageAttemptId).not.toBe(round1State.currentStageAttemptId);

    // A stale tab holding Round 1's attempt token must be rejected on Round 2.
    expect(() =>
      assertExpectedExecutionStageMatch({
        executionState: round2State,
        expectedStageId: round1State.currentStageId!,
        expectedStageAttemptId: round1State.currentStageAttemptId,
        actor: { userId: boardUserId },
      }),
    ).toThrow(/stage has changed/i);

    // Drift repair on the same pending round preserves the active attempt token.
    const driftRepair = applyIssueExecutionPolicyTransition({
      issue: {
        status: "in_progress",
        assigneeAgentId: null,
        assigneeUserId: boardUserId,
        executionState: round2State,
      },
      policy,
      requestedAssigneePatch: {},
      actor: { agentId: coderAgentId },
    });
    expect((driftRepair.patch.executionState as IssueExecutionState).currentStageAttemptId).toBe(
      round2State.currentStageAttemptId,
    );
  });
});
