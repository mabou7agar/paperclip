import type { AttentionItem, Issue } from "@paperclipai/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { askMessage, opensOnForYou, parseCardParam, parseTaskParam, pickAskAgent, stuckTasks, waitingText, whoMustAct } from "./for-you";
import { isAttentionFeedLocation } from "./live-invalidation-policy";
import { applyCompanyPrefix } from "./company-routes";

afterEach(() => vi.unstubAllGlobals());

const item = (overrides: Record<string, unknown>) => ({
  sourceKind: "issue_thread_interaction",
  subject: { kind: "interaction", id: "card-1", title: "Plan", identifier: null, href: null, metadata: { kind: "ask_user_questions" } },
  relatedIssue: { id: "issue-1", identifier: "PAP-7", title: "Launch", href: "/issues/PAP-7" },
  ...overrides,
}) as unknown as AttentionItem;

describe("For you", () => {
  it("opens first only in the installed app on a phone", () => {
    expect(opensOnForYou(true, 390)).toBe(true);
    expect(opensOnForYou(false, 390)).toBe(false);
    expect(opensOnForYou(true, 1280)).toBe(false);
  });
  it("is a company page that shows the shared attention list", () => {
    expect(applyCompanyPrefix("/for-you?card=a%3Ab", "PAP")).toBe("/PAP/for-you?card=a%3Ab");
    expect(isAttentionFeedLocation("/PAP/for-you", "?card=a%3Ab")).toBe(true);
  });
  it("says the question, or what is stuck and what to do, once", () => {
    expect(waitingText(item({ detail: { kind: "questions", questionCount: 1, firstQuestionText: "Today?" } }))).toMatchObject({ ask: "Plan", context: "Today?", action: "Answer" });
    expect(waitingText(item({ detail: { kind: "questions", questionCount: 1, firstQuestionText: "Plan" } })).context).toBeNull();
    expect(waitingText(item({ sourceKind: "approval" })).ask).toBe("Approve “Plan”?");
    const blocker = (overrides: Record<string, unknown>, blockedTaskCount = 0) => waitingText(item({
      sourceKind: "blocker_attention", whyNow: `Blocks ${blockedTaskCount} tasks and needs human attention.`, detail: { kind: "blocker", blockingIssue: null, blockedTaskCount },
      subject: { id: "issue-4", identifier: "PAP-4", title: "Photos", metadata: {} }, relatedIssue: null, ...overrides,
    }), () => "Nora");
    expect(blocker({})).toEqual({ ask: "PAP-4 is stuck", context: "Photos", todo: "Open PAP-4 and choose who does it.", action: "Open PAP-4" });
    expect(blocker({ relatedIssue: { id: "issue-7", identifier: "PAP-7", title: "Launch" } }, 2)).toEqual({
      ask: "PAP-7 is stuck", context: "Launch", todo: "It waits for PAP-4: Photos. 1 other task waits too. Open PAP-4 and choose who does it.", action: "Open PAP-4",
    });
    expect(blocker({ subject: { id: "issue-4", identifier: "PAP-4", title: "Photos", metadata: { assigneeAgentId: "nora" } } }).todo).toBe("Open PAP-4 and tell Nora how to go on.");
    expect(blocker({ whyNow: "Send me the invoice." }).todo).toBe("Send me the invoice.");
  });
  it("reads links from notifications strictly", () => {
    expect(parseCardParam("approval:1:2")).toEqual({ sourceKind: "approval", sourceId: "1:2" });
    for (const bad of [null, "", "approval", ":1", "approval:"]) expect(parseCardParam(bad)).toBeNull();
    expect(parseTaskParam("PAP-7")).toBe("PAP-7");
    for (const bad of [null, "../x", "PAP-7/..", "//evil.test"]) expect(parseTaskParam(bad)).toBeNull();
  });
  it("lists stuck tasks once, leaving out those with a card above", () => {
    const attention = { interactionId: null, approvalId: null };
    const issues = [
      { id: "issue-1", blockedInboxAttention: attention },
      { id: "issue-2", blockedInboxAttention: { ...attention, interactionId: "card-1" } },
      { id: "issue-3", blockedInboxAttention: attention },
      { id: "issue-4", blockedInboxAttention: null },
    ] as unknown as Issue[];
    expect(stuckTasks(issues, [item({})]).map((row) => row.issue.id)).toEqual(["issue-3"]);
  });
  it("names who must act", () => {
    const names = { currentUserId: "me", agentName: () => "Nora", userName: (id: string) => id === "bo" ? "Bo" : null };
    const owner = (type: string, extra = {}) => ({ owner: { type, agentId: null, userId: null, label: null, ...extra } }) as Parameters<typeof whoMustAct>[0];
    expect(whoMustAct(owner("user", { userId: "me" }), names)).toBe("You");
    expect(whoMustAct(owner("user", { userId: "bo" }), names)).toBe("Bo");
    expect(whoMustAct(owner("agent", { agentId: "a" }), names)).toBe("Nora");
    expect(whoMustAct(owner("unknown"), names)).toBe("Nobody yet");
  });
  it("asks the last chosen agent, else the primary, else the one that leads", () => {
    const agent = (id: string, status = "idle", role = "general", reportsTo: string | null = "x") => ({ id, status, role, reportsTo }) as Parameters<typeof pickAskAgent>[0][number];
    const agents = [agent("gone", "terminated"), agent("worker"), agent("boss", "idle", "ceo", null)];
    expect(pickAskAgent(agents, ["worker", "boss"])?.id).toBe("worker");
    expect(pickAskAgent(agents, ["gone", null, undefined])?.id).toBe("boss");
    expect(pickAskAgent([agent("a", "paused", "ceo"), agent("b")], [])?.id).toBe("b");
    expect(pickAskAgent([agent("gone", "terminated")], [])).toBeNull();
  });
  it("names the task in a question about it", () => {
    expect(askMessage(" Why? ", { identifier: "PAP-7", title: "Launch", href: null })).toBe("About PAP-7: Launch\n\nWhy?");
    expect(askMessage(" Why? ", null)).toBe("Why?");
  });
});
