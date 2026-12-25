import type { AttentionItem, Issue } from "@paperclipai/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { askMessage, opensOnForYou, parseCardParam, parseTaskParam, pickAskAgent, stuckTasks, waitingGuidance, whoMustAct } from "./for-you";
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
  it("says what is stuck and what to do", () => {
    expect(waitingGuidance(item({}))).toBe("PAP-7 is waiting for you. Answer the question to let it continue.");
    expect(waitingGuidance(item({ sourceKind: "approval", relatedIssue: null }))).toBe("An agent is waiting for you. Approve it, or reject it.");
    expect(waitingGuidance(item({}), false)).toBe("PAP-7 is waiting for an answer. Answer the question to let it continue.");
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
