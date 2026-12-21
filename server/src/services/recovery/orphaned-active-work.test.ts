import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  classifyOrphanedActiveWork,
  orphanedActiveWorkFingerprint,
  upstreamGraphHasCycle,
  type OrphanedActiveWorkFacts,
  type OrphanedActiveWorkParticipant,
} from "./orphaned-active-work.js";

const here = dirname(fileURLToPath(import.meta.url));
const AGENT = "11111111-1111-4111-8111-111111111111";
const STAGE_AGENT = "22222222-2222-4222-8222-222222222222";

function agentParticipant(overrides: Partial<Extract<OrphanedActiveWorkParticipant, { kind: "agent" }>> = {}): OrphanedActiveWorkParticipant {
  return { kind: "agent", agentId: AGENT, source: "assignee", paused: false, pauseReason: null, budgetHold: false,
    eligibility: "eligible", ...overrides };
}

function facts(overrides: Partial<OrphanedActiveWorkFacts> = {}): OrphanedActiveWorkFacts {
  return {
    issueId: "33333333-3333-4333-8333-333333333333",
    companyId: "44444444-4444-4444-8444-444444444444",
    status: "in_progress",
    hidden: false,
    unreadable: [],
    pauseHold: false,
    pendingInteraction: false,
    pendingApproval: false,
    dependency: "none",
    responseWait: false,
    answerHeld: false,
    reviewHoldEscalated: false,
    providerQuotaMonitor: false,
    invocationBudgetBlocked: false,
    caseHandoff: false,
    sessionGoal: false,
    authSuppressed: false,
    participant: agentParticipant(),
    participantExecutionPath: false,
    otherExecutionPath: false,
    monitor: "none",
    boardRecoveryActionKind: null,
    unblockDescriptor: false,
    ...overrides,
  };
}

const label = (input: OrphanedActiveWorkFacts) => {
  const result = classifyOrphanedActiveWork(input);
  return result ? `${result.class}:${result.cause}` : "out_of_scope";
};

describe("T-1 classifier: one fixture per rule (first match wins)", () => {
  it.each([
    ["1 done is out of scope", facts({ status: "done" }), "out_of_scope"],
    ["1 backlog is out of scope", facts({ status: "backlog" }), "out_of_scope"],
    ["1 hidden is out of scope", facts({ hidden: true }), "out_of_scope"],
    ["2 unreadable evidence", facts({ unreadable: ["execution_state"], participant: { kind: "none" } }), "ambiguous:unreadable:execution_state"],
    ["3 pause hold", facts({ pauseHold: true, participant: { kind: "none" } }), "wait:paused"],
    ["4 approval", facts({ pendingApproval: true, participant: { kind: "none" } }), "wait:approval"],
    ["4 interaction", facts({ pendingInteraction: true, participant: { kind: "none" } }), "wait:interaction"],
    ["5 dependency", facts({ dependency: "unresolved", status: "blocked", participant: { kind: "none" } }), "wait:dependency"],
    ["5 dependency cycle", facts({ dependency: "cycle", status: "blocked" }), "ambiguous:dependency_cycle"],
    ["5 native/chat response wait", facts({ responseWait: true }), "wait:response"],
    ["6 W-S1 held answer", facts({ answerHeld: true, status: "blocked" }), "wait:answer_held"],
    ["6 R-1 escalated review hold", facts({ reviewHoldEscalated: true, status: "in_review" }), "wait:review_hold_escalated"],
    ["7 budget pause", facts({ participant: agentParticipant({ paused: true, pauseReason: "budget" }) }), "wait:budget_or_quota"],
    ["7 budget hold", facts({ participant: agentParticipant({ budgetHold: true }) }), "wait:budget_or_quota"],
    ["7 quota monitor", facts({ providerQuotaMonitor: true }), "wait:budget_or_quota"],
    ["7 invocation budget block", facts({ invocationBudgetBlocked: true }), "wait:budget_or_quota"],
    ["8 case handoff", facts({ caseHandoff: true }), "wait:case_handoff"],
    ["8 session goal", facts({ sessionGoal: true }), "wait:session_goal"],
    ["8 authentication suppression", facts({ authSuppressed: true }), "wait:auth_suppressed"],
    ["10 participant execution path", facts({ participantExecutionPath: true }), "live:execution"],
    ["11 valid monitor", facts({ monitor: "valid" }), "wait:monitor"],
    ["12 paused participant", facts({ participant: agentParticipant({ paused: true, pauseReason: "manual" }) }), "wait:agent_paused:manual"],
    ["13 human participant", facts({ participant: { kind: "user", userId: "user-1", source: "assignee" } }), "wait:human_owned"],
    ["14 no owner", facts({ participant: { kind: "none" } }), "orphan:no_owner"],
    ["14 terminated", facts({ participant: agentParticipant({ eligibility: "terminated" }) }), "orphan:participant_ineligible:terminated"],
    ["14 pending approval", facts({ participant: agentParticipant({ eligibility: "pending_approval" }) }), "orphan:participant_ineligible:pending_approval"],
    ["14 awaiting setup", facts({ participant: agentParticipant({ eligibility: "awaiting_setup" }) }), "orphan:participant_ineligible:awaiting_setup"],
    ["14 terminated manager", facts({ participant: agentParticipant({ eligibility: "manager_terminated" }) }), "orphan:participant_ineligible:manager_terminated"],
    ["14 reporting cycle", facts({ participant: agentParticipant({ eligibility: "reporting_cycle" }) }), "orphan:participant_ineligible:reporting_cycle"],
    ["15 board recovery action", facts({ boardRecoveryActionKind: "stranded_assigned_issue" }), "ambiguous:recovery_unresolved:stranded_assigned_issue"],
    ["16 descriptor only", facts({ status: "blocked", unblockDescriptor: true }), "ambiguous:descriptor_only"],
    ["17 idle in progress", facts(), "orphan:idle_no_event:in_progress"],
    ["17 idle todo", facts({ status: "todo" }), "orphan:idle_no_event:todo"],
    ["17 idle blocked", facts({ status: "blocked" }), "orphan:idle_no_event:blocked"],
  ])("rule %s", (_name, input, expected) => {
    expect(label(input)).toBe(expected);
  });

  it("notes stale and invalid paths without counting them", () => {
    const result = classifyOrphanedActiveWork(facts({ otherExecutionPath: true, monitor: "invalid" }));
    expect(result).toMatchObject({ class: "orphan", cause: "idle_no_event:in_progress",
      missingPathKinds: ["invalid_monitor", "stale_path:execution"] });
  });
});

describe("T-2 every wait wins over owner eligibility (R2-X03)", () => {
  const owners: Array<[string, OrphanedActiveWorkParticipant]> = [
    ["no assignee", { kind: "none" }],
    ["paused manual", agentParticipant({ paused: true, pauseReason: "manual" })],
    ["paused system", agentParticipant({ paused: true, pauseReason: "system" })],
    ["paused company", agentParticipant({ paused: true, pauseReason: "company_archived" })],
    ["paused setup", agentParticipant({ paused: true, pauseReason: "setup" })],
    ["paused budget", agentParticipant({ paused: true, pauseReason: "budget" })],
    ["terminated", agentParticipant({ eligibility: "terminated" })],
    ["pending approval", agentParticipant({ eligibility: "pending_approval" })],
  ];
  const waits: Array<[string, Partial<OrphanedActiveWorkFacts>]> = [
    ["pause hold", { pauseHold: true }],
    ["dependency", { dependency: "unresolved", status: "blocked" }],
    ["approval", { pendingApproval: true }],
    ["interaction", { pendingInteraction: true }],
    ["W-S1 held", { answerHeld: true }],
    ["budget", { invocationBudgetBlocked: true }],
    ["quota monitor", { providerQuotaMonitor: true }],
    ["case handoff", { caseHandoff: true }],
    ["session goal", { sessionGoal: true }],
    ["auth suppression", { authSuppressed: true }],
  ];
  for (const [ownerName, participant] of owners) {
    for (const [waitName, wait] of waits) {
      it(`${ownerName} x ${waitName} is a wait`, () => {
        expect(classifyOrphanedActiveWork(facts({ participant, ...wait }))?.class).toBe("wait");
      });
    }
    it(`${ownerName} x eligible stage participant is a wait`, () => {
      const result = classifyOrphanedActiveWork(facts({ status: "in_review",
        participant: agentParticipant({ agentId: STAGE_AGENT, source: "stage" }) }));
      expect(result).toMatchObject({ class: "wait", cause: "review_participant", effectiveParticipantId: STAGE_AGENT });
    });
    it(`${ownerName} x ineligible stage participant is an orphan`, () => {
      const result = classifyOrphanedActiveWork(facts({ status: "in_review",
        participant: agentParticipant({ agentId: STAGE_AGENT, source: "stage", eligibility: "terminated" }) }));
      expect(result).toMatchObject({ class: "orphan", cause: "participant_ineligible:terminated" });
    });
    it(`${ownerName} with no wait: only a pause is a wait, otherwise an orphan`, () => {
      const result = classifyOrphanedActiveWork(facts({ participant }));
      const paused = participant.kind === "agent" && participant.paused;
      expect(result?.class).toBe(paused ? "wait" : "orphan");
    });
  }
});

describe("T-3 effective participant", () => {
  it("an in-review stage participant replaces the assignee", () => {
    const eligible = classifyOrphanedActiveWork(facts({ status: "in_review",
      participant: agentParticipant({ agentId: STAGE_AGENT, source: "stage" }) }));
    expect(eligible).toMatchObject({ class: "wait", effectiveParticipantId: STAGE_AGENT });
    const ineligible = classifyOrphanedActiveWork(facts({ status: "in_review",
      participant: agentParticipant({ agentId: STAGE_AGENT, source: "stage", eligibility: "missing" }) }));
    expect(ineligible).toMatchObject({ class: "orphan", cause: "participant_ineligible:missing" });
  });
});

describe("T-5 fingerprint", () => {
  const base = facts();
  const fp = (input: OrphanedActiveWorkFacts) =>
    orphanedActiveWorkFingerprint({ issueId: input.issueId, status: input.status }, classifyOrphanedActiveWork(input)!);
  it("is unchanged by facts outside the fingerprint (comments, updatedAt, run ids)", () => {
    expect(fp(base)).toBe(fp(facts()));
    expect(fp(facts({ responseWait: false, pendingInteraction: false }))).toBe(fp(base));
  });
  it("changes with the participant, the status and the missing paths", () => {
    expect(fp(facts({ participant: agentParticipant({ agentId: STAGE_AGENT }) }))).not.toBe(fp(base));
    expect(fp(facts({ status: "todo" }))).not.toBe(fp(base));
    expect(fp(facts({ otherExecutionPath: true }))).not.toBe(fp(base));
  });
});

describe("F1 upstream cycle detection (blocked issue -> its open blockers)", () => {
  const graph = (edges: Record<string, string[]>) => new Map(Object.entries(edges));
  it("finds a cycle that does not pass through the start issue", () => {
    expect(upstreamGraphHasCycle(graph({ A: ["B"], B: ["C"], C: ["B"] }))).toBe(true);
    expect(upstreamGraphHasCycle(graph({ A: ["B"], B: ["A"] }))).toBe(true);
    expect(upstreamGraphHasCycle(graph({ A: ["B"], B: ["C"], C: ["D"], D: ["C"] }))).toBe(true);
  });
  it("keeps an acyclic diamond and a chain acyclic", () => {
    expect(upstreamGraphHasCycle(graph({ A: ["B", "C"], B: ["D"], C: ["D"] }))).toBe(false);
    expect(upstreamGraphHasCycle(graph({ A: ["B"], B: ["C"] }))).toBe(false);
    expect(upstreamGraphHasCycle(graph({}))).toBe(false);
  });
});

describe("T-10 no timer, interval, deadline queue or start-up scan", () => {
  const sources = [
    "./orphaned-active-work.ts",
    "./orphaned-active-work-notifications.ts",
    "../../routes/orphaned-active-work.ts",
  ].map((path) => [path, readFileSync(resolve(here, path), "utf8")] as const);

  it.each(sources)("%s adds no timer or deadline work and no recovery notifier", (_path, source) => {
    expect(source).not.toMatch(/setTimeout|setInterval|setImmediate|scoped-deadline|scopedDeadline|registerTaskWatchdog|deliveryWork\.register|notifyIssueRecovery|enqueueWakeup|\.wakeup\(/);
  });

  it("writes only activity rows and never touches issues, agents, wakes, recovery actions or the Watchdog", () => {
    const [, source] = sources[0]!;
    // The only write is persistActivity (activity_log rows).
    expect(source).not.toMatch(/\b(tx|db|database)\s*\.\s*(update|delete|insert)\(/);
    expect(source.match(/persistActivity\(/g)).toHaveLength(2);
    expect(source).not.toMatch(/heartbeatRunWatchdogDecisions|issueRecoveryActions\b.*insert|recordWatchdogDecision/);
  });

  it("the server only subscribes at start-up; nothing calls the projection", () => {
    const index = readFileSync(resolve(here, "../../index.ts"), "utf8");
    const app = readFileSync(resolve(here, "../../app.ts"), "utf8");
    expect(index).toContain("installOrphanedActiveWorkDetector(db as any);");
    expect(index).not.toMatch(/evaluateOrphanedActiveWork|readOrphanedActiveWorkProjection/);
    expect(app).toContain("api.use(orphanedActiveWorkRoutes(db));");
    // Check 7: the only caller of the projection is its route.
    const root = resolve(here, "../..");
    const callers: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) { if (entry.name !== "__tests__" && entry.name !== "node_modules") walk(path); continue; }
        if (!/\.ts$/.test(entry.name) || /\.test\.ts$/.test(entry.name)) continue;
        if (readFileSync(path, "utf8").includes("readOrphanedActiveWorkProjection(")) callers.push(relative(root, path));
      }
    };
    walk(root);
    expect(callers.sort()).toEqual(["routes/orphaned-active-work.ts", "services/recovery/orphaned-active-work.ts"]);
  });
});
