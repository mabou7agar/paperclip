import { and, eq } from "drizzle-orm";
import type { ActionEvent } from "chat";
import type { Db } from "@paperclipai/db";
import {
  chatActions,
  chatConversations,
  chatExternalPrincipals,
  chatPublications,
  issues,
  issueThreadInteractions,
} from "@paperclipai/db";
import type { IssueThreadInteraction } from "@paperclipai/shared";
import { notifyChatConfirmationWork } from "../../chat-confirmation-notifications.js";
import { nativeChatConfirmation } from "../../chat-interaction-publications.js";
import type { ChatSdkCallbackEvent, ChatSdkMessageCallbackEvent } from "../../chat-sdk-runtime.js";
import { evaluateIssueThreadInteractionResolverAudience } from "../../issue-thread-interaction-resolution.js";
import { issueThreadInteractionService } from "../../issue-thread-interactions.js";
import type { DbTransaction, EndpointRecord, EndpointRow, RuntimeContext } from "../runtime-types.js";
import { TELEGRAM_CONFIRMATION_IN_PAPERCLIP_NOTICE } from "../../chat-telegram-ephemeral.js";
import { clampTelegramPromptExcerpt } from "./callback-dedupe.js";
import { telegramConfirmationNeedsPaperclip } from "./interaction-cards.js";
import {
  postTelegramReplyPrompt,
  telegramReplyTextProblem,
  type TelegramCustomAnswerPromptDeps,
} from "./reply-prompt.js";

const MAX_REASON_LENGTH = 4_000;
const ALREADY_SETTLED_NOTICE = "This request was already settled or has expired, so your reply was not used.";

type LinkedPrincipal = { principal: typeof chatExternalPrincipals.$inferSelect; userId: string };

function reasonConfirmation(interaction: IssueThreadInteraction, userId: string) {
  const confirmation = nativeChatConfirmation(interaction, { allowRequiredReason: true });
  return confirmation?.payload.rejectRequiresReason === true &&
    evaluateIssueThreadInteractionResolverAudience({ actor: { type: "user", userId }, interaction }).allowed
    ? confirmation
    : null;
}

/** Reject on a card that needs a reason: ask for it, and change nothing yet. */
export async function handleTelegramRejectReasonPrompt(
  db: Db,
  deps: TelegramCustomAnswerPromptDeps,
  input: {
    record: EndpointRecord;
    event: ChatSdkCallbackEvent<ActionEvent>;
    runtimeContext: RuntimeContext;
    conversation: typeof chatConversations.$inferSelect;
    principal: LinkedPrincipal;
    publication: typeof chatPublications.$inferSelect;
    interaction: IssueThreadInteraction;
    tokenPayload: Record<string, unknown>;
    deny: () => Promise<void>;
  },
): Promise<{ committed: boolean }> {
  const { interaction, principal, publication, tokenPayload } = input;
  if (telegramConfirmationNeedsPaperclip(interaction, publication.payload.card)) {
    await deps.sendCallbackAlert(input.record.endpoint, input.event, TELEGRAM_CONFIRMATION_IN_PAPERCLIP_NOTICE);
    return { committed: true };
  }
  const confirmation = reasonConfirmation(interaction, principal.userId);
  if (!confirmation || typeof tokenPayload.rejectActionId !== "string") {
    await input.deny();
    return { committed: true };
  }
  const { payload } = confirmation;
  return postTelegramReplyPrompt(db, deps, {
    ...input,
    promptText: [
      `Reply directly to this message with your reason for "${payload.rejectLabel?.trim() || "Reject"}":`,
      clampTelegramPromptExcerpt(payload.prompt),
      ...(payload.rejectReasonLabel?.trim() ? [payload.rejectReasonLabel.trim()] : []),
      "Nothing is decided until you send the reason.",
    ].join("\n\n"),
    promptPayload: {
      version: 1,
      mode: "reject_reason",
      publicationId: publication.id,
      interactionId: interaction.id,
      rejectActionId: tokenPayload.rejectActionId,
      principalId: principal.principal.id,
      userId: principal.userId,
      expiresAt: tokenPayload.expiresAt,
    },
  });
}

/** The reply to that prompt: reject with the reason, through the ordinary confirmation ledger. */
export async function handleTelegramRejectReasonReply(
  db: Db,
  deps: Pick<TelegramCustomAnswerPromptDeps, "requireCurrentExternalActionAuthorization" | "isExternalActionAuthorizationChange"> & {
    settleConfirmationAction: (actionId: string) => Promise<boolean>;
    scheduleMessageProcessing: (task: () => Promise<void>) => void;
    processPendingPublications: () => Promise<unknown>;
  },
  input: {
    endpoint: EndpointRow;
    event: ChatSdkMessageCallbackEvent;
    runtimeContext: RuntimeContext;
    conversation: typeof chatConversations.$inferSelect;
    prompt: Pick<typeof chatActions.$inferSelect, "status" | "payload">;
    principal: LinkedPrincipal;
    notify: (text: string, suffix: string) => Promise<void>;
  },
): Promise<void> {
  const { endpoint, event, conversation, prompt, principal, notify } = input;
  const { message } = event;
  const expiresAt = typeof prompt.payload.expiresAt === "string" ? Date.parse(prompt.payload.expiresAt) : Number.NaN;
  if (prompt.status !== "issued" || !Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
    return notify(ALREADY_SETTLED_NOTICE, "settled");
  }
  if (prompt.payload.principalId !== principal.principal.id || prompt.payload.userId !== principal.userId) {
    return notify("Only the person who tapped the button can use this message. Tap it on the card yourself first.", "other_person");
  }
  const interaction = (await issueThreadInteractionService(db).listForIssue(conversation.issueId))
    .find((candidate) => candidate.id === prompt.payload.interactionId);
  if (!interaction || interaction.status !== "pending") return notify(ALREADY_SETTLED_NOTICE, "settled");
  if (!reasonConfirmation(interaction, principal.userId)) {
    return notify("You cannot decide this request here. Open it in Paperclip.", "unauthorized");
  }
  const reason = message.text.trim();
  const problem = telegramReplyTextProblem(message) ??
    (!reason ? "A reason is required." : null) ??
    (reason.length > MAX_REASON_LENGTH ? `The reason must be at most ${MAX_REASON_LENGTH} characters.` : null);
  if (problem) return notify(`${problem} Reply to the same message to try again.`, "invalid");

  const [issue, action] = await Promise.all([
    db
      .select({ id: issues.id, companyId: issues.companyId })
      .from(issues)
      .where(and(eq(issues.companyId, endpoint.companyId), eq(issues.id, conversation.issueId)))
      .then((rows) => rows[0] ?? null),
    db
      .select()
      .from(chatActions)
      .where(and(
        eq(chatActions.companyId, endpoint.companyId),
        eq(chatActions.endpointId, endpoint.id),
        eq(chatActions.conversationId, conversation.id),
        eq(chatActions.kind, "confirmation_response"),
        eq(chatActions.providerActionId, String(prompt.payload.rejectActionId)),
      ))
      .then((rows) => rows[0] ?? null),
  ]);
  if (!issue || !action || action.payload.decision !== "reject" || action.payload.interactionId !== interaction.id) {
    return notify(ALREADY_SETTLED_NOTICE, "settled");
  }
  try {
    await issueThreadInteractionService(db).rejectInteraction(
      issue,
      interaction.id,
      { reason },
      { userId: principal.userId },
      {
        beforeResolveInTransaction: (tx: DbTransaction) =>
          deps.requireCurrentExternalActionAuthorization(tx, {
            conversationId: conversation.id,
            endpointId: endpoint.id,
            expectedUserId: principal.userId,
            principalId: principal.principal.id,
            runtimeContext: input.runtimeContext,
          }),
        afterResolveInTransaction: async (tx: DbTransaction, resolved: IssueThreadInteraction) => {
          await notifyChatConfirmationWork(tx, { companyId: action.companyId, issueId: conversation.issueId });
          const [owned] = await tx
            .update(chatActions)
            .set({
              principalId: principal.principal.id,
              status: "processing",
              payload: { ...action.payload, reasonMessageId: message.id },
              result: {
                code: "confirmation_resolution_committed_by_provider",
                interactionId: resolved.id,
                interactionStatus: resolved.status,
              },
              updatedAt: new Date(),
            })
            .where(and(eq(chatActions.id, action.id), eq(chatActions.status, "issued")))
            .returning({ id: chatActions.id });
          if (!owned) throw new Error("Telegram rejection ownership changed before commit");
          await tx.insert(chatActions).values({
            companyId: endpoint.companyId,
            endpointId: endpoint.id,
            conversationId: conversation.id,
            principalId: principal.principal.id,
            kind: "telegram_reply_question_dedupe",
            providerActionId: `telegram_reply_processed:${message.id}`,
            payload: {
              version: 1,
              interactionId: resolved.id,
              publicationId: prompt.payload.publicationId,
              replyMessageId: message.id,
            },
            status: "processed",
          }).onConflictDoNothing();
        },
      },
    );
  } catch (error) {
    if (deps.isExternalActionAuthorizationChange(error)) {
      return notify("Your account is no longer authorized to decide this request.", "auth_changed");
    }
    const [current] = await db
      .select({ interactionStatus: issueThreadInteractions.status, actionStatus: chatActions.status })
      .from(issueThreadInteractions)
      .innerJoin(chatActions, eq(chatActions.id, action.id))
      .where(eq(issueThreadInteractions.id, interaction.id));
    if (!current || current.interactionStatus === "pending") throw error;
    // A second copy of this reply lost to the first one, which settles it.
    if (current.actionStatus === "processed") return;
    if (current.actionStatus !== "processing") return notify(ALREADY_SETTLED_NOTICE, "settled");
  }
  // The committed action also settles from its own durable queue if this
  // process stops here.
  await deps.settleConfirmationAction(action.id);
  deps.scheduleMessageProcessing(async () => {
    await deps.processPendingPublications();
  });
}
