import { agents, chatConversations, issues } from "@paperclipai/db";
import { and, eq } from "drizzle-orm";
import type { ActivityPublication } from "../../activity-log.js";
import { logActivity } from "../../activity-log.js";
import type { DbOrTransaction } from "../runtime-types.js";
import type { issueService } from "../../issues.js";

export const CHAT_AGENT_ROLLOVER_ACTION = "chat_conversation.agent_rollover";

type IssuesForRollover = Pick<ReturnType<typeof issueService>, "addComment" | "update">;

/**
 * A bound task keeps its agent for life (issues.update refuses to change the
 * assignee of a task bound to a chat). When routing now picks another agent
 * (a customer agent was set, changed or removed, or the channel's agent
 * changed), the conversation rolls over instead of being reassigned.
 */
export function chatConversationNeedsAgentRollover(
  issue: Pick<typeof issues.$inferSelect, "assigneeAgentId" | "originKind">,
  routedAgentId: string,
  provider?: string,
): boolean {
  // Only tasks the chat itself started roll over. A task bound to a chat from
  // elsewhere (a board task mirrored to a thread) is real work, never
  // cancelled by a routing change. GitHub threads are pull-request work that
  // several review threads share, so they keep their task as well.
  if (issue.originKind !== "chat_channel" || provider === "github") return false;
  return issue.assigneeAgentId !== routedAgentId;
}

export function supersededComment(agentLabel: string): string {
  return `Superseded: this chat is now handled by ${agentLabel}. The next message continues in a new conversation.`;
}

/** The label a person sees for the agent that takes over: its name, else its role. */
export async function rolloverAgentLabel(tx: DbOrTransaction, companyId: string, agentId: string): Promise<string> {
  const [agent] = await tx
    .select({ name: agents.name, role: agents.role })
    .from(agents)
    .where(and(eq(agents.id, agentId), eq(agents.companyId, companyId)));
  return agent?.name?.trim() || agent?.role?.trim() || "another agent";
}

/**
 * Inside the inbound task transaction: complete the old conversation and
 * cancel its task with a system comment. Nothing is published to the chat
 * (system comments are never chat replies). The caller then starts the next
 * session generation for the routed agent and processes the message there.
 */
export async function supersedeChatConversation(
  tx: DbOrTransaction,
  issuesSvc: IssuesForRollover,
  input: {
    companyId: string;
    endpointId: string;
    conversationId: string;
    issueId: string;
    /** A task that is already done or cancelled is left as it is. */
    issueStatus: string;
    previousAgentId: string | null;
    routedAgentId: string;
    actorUserId: string | null;
    activityPublications?: ActivityPublication[];
  },
): Promise<void> {
  await tx
    .update(chatConversations)
    .set({ state: "completed", updatedAt: new Date() })
    .where(and(eq(chatConversations.id, input.conversationId), eq(chatConversations.companyId, input.companyId)));
  if (input.issueStatus !== "done" && input.issueStatus !== "cancelled") {
    const label = await rolloverAgentLabel(tx, input.companyId, input.routedAgentId);
    await issuesSvc.addComment(input.issueId, supersededComment(label), {}, { authorType: "system" }, tx);
    await issuesSvc.update(
      input.issueId,
      { status: "cancelled", actorUserId: input.actorUserId, companyGuard: input.companyId },
      tx,
      input.activityPublications,
    );
  }
  await logActivity(tx as never, {
    companyId: input.companyId,
    actorType: "system",
    actorId: "chat_agent_rollover",
    action: CHAT_AGENT_ROLLOVER_ACTION,
    entityType: "issue",
    entityId: input.issueId,
    issueId: input.issueId,
    details: {
      conversationId: input.conversationId,
      endpointId: input.endpointId,
      previousAgentId: input.previousAgentId,
      routedAgentId: input.routedAgentId,
    },
  }, input.activityPublications);
}
