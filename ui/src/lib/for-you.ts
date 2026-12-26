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

export interface WaitingText {
  /** The question, or what is stuck. It is the card's heading and is said once. */
  ask: string;
  /** One line that helps to answer, when there is one. */
  context: string | null;
  /** What to do, for a card that is not answered in place. */
  todo: string | null;
  /** The button that opens the card's answers, or the page where it is handled. */
  action: string;
}

/** What a waiting card says, in plain words and without repeating itself. */
export function waitingText(item: AttentionItem, agentName: (id: string) => string | null = () => null): WaitingText {
  const task = attentionTaskRef(item)?.identifier ?? null;
  const title = item.subject.title?.trim() || null;
  const about = item.relatedIssue?.title?.trim() || title;
  const { detail } = item;
  const metadata = item.subject.metadata ?? {};
  const text = (ask: string, context: string | null, action: string, todo: string | null = null): WaitingText =>
    ({ ask, context: context && context !== ask ? context : null, todo, action });
  switch (item.sourceKind) {
    case "issue_thread_interaction": {
      const context = detail?.kind === "questions" ? detail.firstQuestionText
        : detail?.kind === "confirmation" || detail?.kind === "checkbox_confirmation" || detail?.kind === "item_verdicts" ? detail.promptExcerpt
          : null;
      const answer = metadata.kind === "ask_user_questions" ? "Answer" : "Open and choose";
      return text(title ?? context ?? "An agent needs your answer", context ?? null, answer);
    }
    case "decision": return text(title ?? "Choose one", null, "Choose");
    case "approval": {
      const ask = !title ? "Do you approve this?" : /[?\u061f]$/.test(title) || /^approve\b/i.test(title) ? title : `Approve “${title}”?`;
      return text(ask, detail?.kind === "approval" ? detail.summaryExcerpt ?? null : null, "Open");
    }
    case "join_request": return text(title ? `Let ${title} join?` : "Let someone new join?", null, "Open");
    case "review": return text(task ? `${task} is ready to check` : "A result is ready to check", about, "Check it");
    case "failed_run": return text(task ? `${task} stopped` : "An agent stopped", about, "Open", "The agent failed. Try again.");
    case "budget_alert": return metadata.thresholdType === "soft"
      ? text("The budget is almost used up", about, "Open")
      : text("Work is paused: the budget is used up", about, "Open");
    case "agent_error_alert": {
      const name = (detail?.kind === "agent_error" ? detail.agentName : null) ?? title;
      return text(`${name ?? "An agent"} stopped working`, null, "Open", "Open it to see why.");
    }
    case "blocker_attention": {
      // The card's subject is the task in the way; its related task is one that waits for it.
      const inTheWay = item.subject.identifier;
      const stuck = item.relatedIssue && item.relatedIssue.id !== item.subject.id ? item.relatedIssue : item.subject;
      const waiting = detail?.kind === "blocker" ? detail.blockedTaskCount ?? 0 : 0;
      const others = stuck === item.subject ? waiting : waiting - 1;
      const worker = typeof metadata.assigneeAgentId === "string" ? agentName(metadata.assigneeAgentId) : null;
      const assigned = Boolean(metadata.assigneeAgentId || metadata.assigneeUserId);
      // An agent may have written what it needs; the feed's own sentence only counts tasks.
      const needed = item.whyNow && !/^Blocks \d+ tasks?\b/.test(item.whyNow) ? item.whyNow : null;
      const todo = [
        stuck !== item.subject ? `It waits for ${[inTheWay, title].filter(Boolean).join(": ")}.` : null,
        others > 0 ? `${others === 1 ? "1 other task waits" : `${others} other tasks wait`} too.` : null,
        needed ?? (assigned ? `Open ${inTheWay ?? "it"} and tell ${worker ?? "the person on it"} how to go on.`
          : `Open ${inTheWay ?? "it"} and choose who does it.`),
      ].filter(Boolean).join(" ");
      return text(stuck.identifier ? `${stuck.identifier} is stuck` : "A task is stuck", stuck.title,
        inTheWay ? `Open ${inTheWay}` : "Open the task", todo);
    }
    case "recovery_action": return item.providerLimit
      ? text(task ? `${task} is paused` : "Work is paused", about, "Open", "The AI account reached its limit. Open it to choose what to do.")
      : text(task ? `${task} stopped` : "Work stopped", about, task ? `Open ${task}` : "Open", "Open it and choose how to go on.");
    default: return text(title ?? item.whyNow, title ? item.whyNow : null, "Open");
  }
}

/** Answers that fit in one row of buttons show at once; longer forms open on a tap. */
export function answersAtOnce(item: AttentionItem): boolean {
  if (item.sourceKind === "issue_thread_interaction") return item.subject.metadata?.kind === "request_confirmation";
  return item.sourceKind === "approval" || item.sourceKind === "join_request"
    || item.sourceKind === "failed_run" || item.sourceKind === "budget_alert";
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
