import type { Agent, AttentionItem, Issue, IssueBlockedInboxAttention, IssueBlockedInboxReason } from "@paperclipai/shared";
import { attentionIsAging, attentionTaskRef } from "./attention";
import { isChromelessDisplayMode } from "./pwa-display-mode";

export const FOR_YOU_PATH = "/for-you";
const PHONE_MAX_WIDTH = 768;

/** The installed app on a phone opens on For you. Browsers and larger windows keep the company home. */
export function opensOnForYou(
  installed: boolean = isChromelessDisplayMode(),
  width: number = typeof window === "undefined" ? Number.POSITIVE_INFINITY : window.innerWidth,
): boolean {
  return installed && width < PHONE_MAX_WIDTH;
}

// --- Waiting cards ---------------------------------------------------------

/** One short sentence: what is stuck and what the person should do about it. */
export function waitingGuidance(item: AttentionItem, owned = true): string {
  const task = attentionTaskRef(item)?.identifier;
  const stopped = `${task ?? "An agent"} is waiting for ${owned ? "you" : "an answer"}.`;
  switch (item.sourceKind) {
    case "issue_thread_interaction":
      switch (item.subject.metadata?.kind) {
        case "ask_user_questions": return `${stopped} Answer the question to let it continue.`;
        case "suggest_tasks": return `${stopped} Choose which suggested tasks to create.`;
        case "request_checkbox_confirmation": return `${stopped} Tick what you agree with, then confirm.`;
        case "request_item_verdicts": return `${stopped} Accept or decline each item.`;
        default: return `${stopped} Accept it, or decline and say what to change.`;
      }
    case "approval": return `${stopped} Approve it, or reject it.`;
    case "decision": return `${stopped} Choose one of the options.`;
    case "join_request": return "Someone asked to join. Let them in, or decline.";
    case "review": return task ? `${task} is ready. Check the result.` : "A result is ready. Check it.";
    case "failed_run": return task ? `${task} stopped because the agent failed. Try again.` : "An agent failed. Try again.";
    case "budget_alert": return "Work is paused by the budget. Raise it, or leave it paused.";
    case "agent_error_alert": return "This agent stopped working. Open it to see why.";
    case "blocker_attention": return task ? `${task} cannot continue. Open it to clear what blocks it.` : "Open the task to clear what blocks it.";
    case "recovery_action": return task ? `${task} stopped. Choose how to continue.` : "Work stopped. Choose how to continue.";
    default: return stopped;
  }
}

/** Cards to answer now, and how many quiet ones are left on the Decisions page. */
export function splitWaitingCards(cards: readonly AttentionItem[]) {
  const current = cards.filter((item) => !item.stale && !attentionIsAging(item));
  return { current, olderCount: cards.length - current.length };
}

/** `?card=<kind>:<id>` from a notification. */
export function parseCardParam(value: string | null): { sourceKind: string; sourceId: string } | null {
  const separator = value?.indexOf(":") ?? -1;
  if (!value || separator <= 0 || separator === value.length - 1) return null;
  return { sourceKind: value.slice(0, separator), sourceId: value.slice(separator + 1) };
}

/** A task key from the address bar is shown and linked, so accept only the shape of one. */
export function parseTaskParam(value: string | null): string | null {
  return value && /^[A-Za-z][A-Za-z0-9]*-\d+$/.test(value) ? value : null;
}

// --- Stuck tasks -----------------------------------------------------------

const STUCK_REASONS: Record<IssueBlockedInboxReason, string> = {
  pending_board_decision: "Waiting for a decision",
  pending_user_decision: "Waiting for an answer",
  missing_successful_run_disposition: "The agent stopped without saying whether it is done",
  blocked_chain_stalled: "Waits for another task that has stopped",
  blocked_by_unassigned_issue: "Waits for a task nobody has taken",
  blocked_by_assigned_backlog_issue: "Waits for a task that has not been started",
  blocked_by_cancelled_issue: "Waits for a task that was cancelled",
  in_review_without_action_path: "Ready to check, but nobody was asked to check it",
  invalid_review_participant: "The person or agent asked to check it cannot do so",
  open_recovery_issue: "Something went wrong and needs a fix",
  external_owner_action: "Waiting for someone outside the company",
  blocked_by_uninvokable_assignee: "Waits for an agent that is paused or stopped",
};

export function stuckReason(attention: Pick<IssueBlockedInboxAttention, "reason">): string {
  return STUCK_REASONS[attention.reason] ?? "Stopped";
}

export function whoMustAct(
  attention: Pick<IssueBlockedInboxAttention, "owner">,
  names: { currentUserId: string | null; agentName: (id: string) => string | null; userName: (id: string) => string | null },
): string {
  const { owner } = attention;
  if (owner.type === "user") {
    if (owner.userId && owner.userId === names.currentUserId) return "You";
    return (owner.userId && names.userName(owner.userId)) || "A teammate";
  }
  if (owner.type === "agent") return (owner.agentId && names.agentName(owner.agentId)) || owner.label || "An agent";
  if (owner.type === "board") return "A person in your company";
  if (owner.type === "external") return owner.label || "Someone outside the company";
  return "Nobody yet";
}

/** Stuck tasks that no card above already covers. */
export function stuckTasks(issues: readonly Issue[], waiting: readonly AttentionItem[]) {
  const shown = new Set(waiting.flatMap((item) => [item.subject.id, item.relatedIssue?.id].filter((id) => id != null)));
  return issues.flatMap((issue) => {
    const attention = issue.blockedInboxAttention;
    if (!attention || shown.has(issue.id)) return [];
    if (attention.interactionId && shown.has(attention.interactionId)) return [];
    if (attention.approvalId && shown.has(attention.approvalId)) return [];
    return [{ issue, attention }];
  });
}

// --- Ask -------------------------------------------------------------------

/** Account data: sign-out and an account switch clear it (`account-browser-data.ts`). */
const askAgentKey = (companyId: string) => `paperclip:for-you:ask-agent:${companyId}`;

export function readAskAgent(companyId: string): string | null {
  try { return localStorage.getItem(askAgentKey(companyId)); } catch { return null; }
}

export function saveAskAgent(companyId: string, agentId: string): void {
  try { localStorage.setItem(askAgentKey(companyId), agentId); } catch { /* Storage unavailable. */ }
}

/** The person's last choice, then their primary agent, then the agent that leads the company. */
export function pickAskAgent<T extends Pick<Agent, "id" | "status" | "role" | "reportsTo">>(
  agents: readonly T[],
  preferred: readonly (string | null | undefined)[],
): T | null {
  const available = agents.filter((agent) => agent.status !== "terminated" && agent.status !== "pending_approval");
  for (const id of preferred) {
    const match = id ? available.find((agent) => agent.id === id) : undefined;
    if (match) return match;
  }
  const answering = available.filter((agent) => agent.status !== "paused");
  const pool = answering.length > 0 ? answering : available;
  return pool.find((agent) => agent.role === "ceo") ?? pool.find((agent) => !agent.reportsTo) ?? pool[0] ?? null;
}

export interface AskSubject {
  identifier: string | null;
  title: string;
  href: string | null;
}

export function askSubject(item: AttentionItem): AskSubject {
  const task = attentionTaskRef(item);
  return {
    identifier: task?.identifier ?? null,
    title: item.relatedIssue?.title ?? item.subject.title ?? "this request",
    href: task?.href ?? null,
  };
}

/** The question with its task named first, so the agent knows what "this" is. */
export function askMessage(question: string, subject: AskSubject | null): string {
  if (!subject) return question.trim();
  const name = subject.identifier ? `${subject.identifier}: ${subject.title}` : subject.title;
  return `About ${name}\n\n${question.trim()}`;
}
