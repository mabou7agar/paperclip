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
import type { AskUserQuestionsInteraction, IssueThreadInteraction } from "@paperclipai/shared";
import { logActivity } from "../../activity-log.js";
import type { ChatSdkCallbackEvent, ChatSdkMessageCallbackEvent } from "../../chat-sdk-runtime.js";
import {
  TELEGRAM_ANSWERS_NOT_ACCEPTED_NOTICE,
  TELEGRAM_CARD_ANSWER_REQUIRED_NOTICE,
  TELEGRAM_CARD_BUSY_NOTICE,
  TELEGRAM_CARD_EDIT_FAILED_NOTICE,
  TELEGRAM_CARD_OTHER_PERSON_NOTICE,
} from "../../chat-telegram-ephemeral.js";
import { publicChatTaskUrl } from "../../chat-task-url.js";
import { evaluateIssueThreadInteractionResolverAudience } from "../../issue-thread-interaction-resolution.js";
import { issueThreadInteractionService } from "../../issue-thread-interactions.js";
import type { questionResponseDeliveryService } from "../../question-response-delivery.js";
import type { ChatEndpointRuntime } from "../../voice/voice-runtime.js";
import type { DbTransaction, EndpointRow, LifecycleRuntimeFence, RuntimeContext } from "../runtime-types.js";
import type { TelegramCallbackClaim } from "./callback-dedupe.js";
import { telegramCallbackQueryId } from "./callback-dedupe.js";
import type { createTelegramCardState } from "./card-state.js";
import {
  telegramPublicationCard,
  validateTelegramQuestionTextAnswer,
  type TelegramCardState,
} from "./interaction-cards.js";
import { telegramReplyTextProblem } from "./reply-prompt.js";
import {
  applyWizardAction,
  applyWizardText,
  initialWizardState,
  telegramWizardPayload,
  TelegramWizardRefusal,
  wizardAnswersToSubmit,
  wizardTextQuestion,
  type TelegramWizardAction,
  type TelegramWizardActor,
} from "./question-wizard.js";

type PublicationRow = typeof chatPublications.$inferSelect;
type ConversationRow = typeof chatConversations.$inferSelect;
type LinkedPrincipal = { principal: typeof chatExternalPrincipals.$inferSelect; userId: string };
type CardTarget = {
  endpoint: EndpointRow;
  conversation: ConversationRow;
  publication: PublicationRow;
  interaction: AskUserQuestionsInteraction;
  seed: string;
  messageId: string;
};

type WizardActionsOptions = {
  cardState: ReturnType<typeof createTelegramCardState>;
  runtimeFor: (endpoint: EndpointRow) => Promise<ChatEndpointRuntime>;
  requireCurrentExternalActionAuthorization: (
    tx: DbTransaction,
    input: {
      conversationId: string;
      endpointId: string;
      expectedUserId: string;
      principalId: string;
      runtimeContext: LifecycleRuntimeFence;
    },
  ) => Promise<void>;
  isExternalActionAuthorizationChange: (error: unknown) => boolean;
  sendCallbackAlert: (endpoint: EndpointRow, event: ChatSdkCallbackEvent<ActionEvent>, text: string) => Promise<void>;
  questionResponses: Pick<ReturnType<typeof questionResponseDeliveryService>, "deliver">;
  scheduleMessageProcessing: (task: () => Promise<void>) => void;
  processPendingPublications: () => Promise<unknown>;
};

const errorStatus = (error: unknown) =>
  typeof error === "object" && error !== null ? (error as { status?: unknown }).status : undefined;

const actorOf = (principal: LinkedPrincipal): TelegramWizardActor =>
  ({ principalId: principal.principal.id, userId: principal.userId });

const replyCallbackId = (messageId: string) => `reply:${messageId}`;

/** Taps, replies and the final submit of a question wizard card. */
export function createTelegramQuestionWizardActions(db: Db, options: WizardActionsOptions) {
  const { cardState, runtimeFor } = options;

  async function loadState(input: { endpoint: EndpointRow; publicationId: string }): Promise<TelegramCardState> {
    const { state } = await cardState.loadCardState(input.endpoint.companyId, input.endpoint.id, input.publicationId);
    return state ?? initialWizardState();
  }

  function mayAnswer(interaction: AskUserQuestionsInteraction, userId: string): boolean {
    return evaluateIssueThreadInteractionResolverAudience({ actor: { type: "user", userId }, interaction }).allowed;
  }

  async function changeCard(
    target: CardTarget,
    callbackId: string | null,
    apply: (state: TelegramCardState) => TelegramCardState,
  ) {
    const { endpoint, conversation, publication, interaction, seed, messageId } = target;
    const thread = async () => (await runtimeFor(endpoint)).thread(conversation.externalThreadId);
    try {
      return await cardState.changeCard({
        companyId: endpoint.companyId,
        endpointId: endpoint.id,
        publicationId: publication.id,
        callbackId,
        initialState: initialWizardState,
        apply,
        thread,
        messageId,
        render: (state) => {
          const payload = telegramWizardPayload({ interaction, seed, state, taskUrl: publicChatTaskUrl(interaction.issueId) });
          return { card: telegramPublicationCard(payload, { page: state.page }), fallbackText: payload.text };
        },
      });
    } finally {
      await showSettledCard(target, thread).catch(() => undefined);
    }
  }

  /**
   * The card may be settled elsewhere while a step is being drawn. This edit
   * would then hide the outcome behind dead buttons, so draw the outcome again.
   */
  async function showSettledCard(target: CardTarget, thread: () => Promise<ReturnType<ChatEndpointRuntime["thread"]>>) {
    const { endpoint, publication, interaction, messageId } = target;
    const settled = await db
      .select({ payload: chatPublications.payload })
      .from(chatPublications)
      .where(and(
        eq(chatPublications.companyId, endpoint.companyId),
        eq(chatPublications.endpointId, endpoint.id),
        eq(chatPublications.conversationId, publication.conversationId),
        eq(chatPublications.idempotencyKey, `interaction-resolution:${interaction.id}:${endpoint.id}`),
      ))
      .then((rows) => rows[0] ?? null);
    const card = settled ? telegramPublicationCard(settled.payload) : null;
    if (!settled || !card) return;
    const runtimeThread = await thread();
    await runtimeThread.adapter.editMessage(runtimeThread.id, messageId, { card, fallbackText: settled.payload.text });
  }

  async function handleWizardTap(input: {
    endpoint: EndpointRow;
    event: ChatSdkCallbackEvent<ActionEvent>;
    runtimeContext: RuntimeContext;
    actionBinding: typeof chatActions.$inferSelect;
    conversation: ConversationRow;
    principal: LinkedPrincipal;
    publication: PublicationRow;
    interaction: IssueThreadInteraction;
    claim: Extract<TelegramCallbackClaim, { claimed: true }>;
    deny: () => Promise<void>;
  }): Promise<void> {
    const { endpoint, event, actionBinding, conversation, principal, publication, interaction, claim } = input;
    const { action, seed } = actionBinding.payload as { action?: TelegramWizardAction; seed?: unknown };
    if (
      interaction.kind !== "ask_user_questions" ||
      !action ||
      typeof seed !== "string" ||
      // A person who could not submit must not hold the draft either.
      !mayAnswer(interaction, principal.userId)
    ) {
      await claim.complete();
      return input.deny();
    }
    const alert = (text: string) => options.sendCallbackAlert(endpoint, event, text);
    const target: CardTarget = { endpoint, conversation, publication, interaction, seed, messageId: event.event.messageId };
    const actor = actorOf(principal);

    if (action.type === "submit") {
      const state = await loadState({ endpoint, publicationId: publication.id });
      const answers = wizardAnswersToSubmit(interaction, state, actor);
      if (answers) {
        // Submit only what the person can see: the summary for exactly this
        // draft must have been drawn.
        const confirmed = await cardState.loadConfirmedSelection(
          endpoint.companyId, endpoint.id, publication.id, initialWizardState().selectedActionIds!,
        );
        if (confirmed.status === "ready" && confirmed.selectedActionIds[0] === state.selectedActionIds?.[0]) {
          await submit({ ...input, interaction, answers });
          return claim.complete();
        }
      }
      return finishTap(
        () => changeCard(target, telegramCallbackQueryId(event), (current) =>
          applyWizardAction(interaction, current, { type: "redraw" }, actor, Date.now())),
        answers ? TELEGRAM_CARD_EDIT_FAILED_NOTICE : null,
      );
    }
    return finishTap(
      () => changeCard(target, telegramCallbackQueryId(event), (current) =>
        applyWizardAction(interaction, current, action, actor, Date.now())),
      null,
    );

    async function finishTap(change: () => ReturnType<typeof changeCard>, notice: string | null): Promise<void> {
      let outcome: Awaited<ReturnType<typeof changeCard>>;
      try {
        outcome = await change();
      } catch (error) {
        if (!(error instanceof TelegramWizardRefusal)) throw error;
        await claim.complete();
        return alert(error.reason === "other_person"
          ? TELEGRAM_CARD_OTHER_PERSON_NOTICE
          : TELEGRAM_CARD_ANSWER_REQUIRED_NOTICE);
      }
      if (outcome.status === "rendered" || (outcome.status === "failed" && outcome.visible)) await claim.complete();
      else await claim.release();
      if (outcome.status === "busy") await alert(TELEGRAM_CARD_BUSY_NOTICE);
      else if (outcome.status === "failed") await alert(TELEGRAM_CARD_EDIT_FAILED_NOTICE);
      else if (notice) await alert(notice);
    }
  }

  async function submit(input: {
    endpoint: EndpointRow;
    event: ChatSdkCallbackEvent<ActionEvent>;
    runtimeContext: RuntimeContext;
    actionBinding: typeof chatActions.$inferSelect;
    conversation: ConversationRow;
    principal: LinkedPrincipal;
    publication: PublicationRow;
    interaction: AskUserQuestionsInteraction;
    answers: NonNullable<ReturnType<typeof wizardAnswersToSubmit>>;
    deny: () => Promise<void>;
  }): Promise<void> {
    const { endpoint, event, actionBinding, conversation, principal, publication, interaction, answers } = input;
    const issue = await db
      .select({ id: issues.id, companyId: issues.companyId, status: issues.status })
      .from(issues)
      .where(and(eq(issues.companyId, endpoint.companyId), eq(issues.id, conversation.issueId)))
      .then((rows) => rows[0] ?? null);
    if (!issue) return input.deny();
    try {
      // The service settles the card, its other buttons and its reply prompt
      // in this same transaction, after the hook has claimed this button.
      await issueThreadInteractionService(db).answerQuestions(
        issue,
        interaction.id,
        { answers },
        { userId: principal.userId },
        {
          beforeResolveInTransaction: (tx: DbTransaction) =>
            options.requireCurrentExternalActionAuthorization(tx, {
              conversationId: conversation.id,
              endpointId: endpoint.id,
              expectedUserId: principal.userId,
              principalId: principal.principal.id,
              runtimeContext: input.runtimeContext,
            }),
          afterResolveInTransaction: async (tx: DbTransaction, resolved: IssueThreadInteraction) => {
            const [completed] = await tx
              .update(chatActions)
              .set({
                principalId: principal.principal.id,
                status: "processed",
                payload: { ...actionBinding.payload, messageId: event.event.messageId, actionId: event.event.actionId },
                result: { interactionId: resolved.id, interactionStatus: resolved.status },
                updatedAt: new Date(),
              })
              .where(and(eq(chatActions.id, actionBinding.id), eq(chatActions.status, "issued")))
              .returning({ id: chatActions.id });
            if (!completed) throw new Error("Telegram submit action ownership changed before commit");
            await logActivity(tx as unknown as Db, {
              companyId: issue.companyId,
              actorType: "user",
              actorId: principal.userId,
              action: "issue.thread_interaction_answered",
              entityType: "issue",
              entityId: issue.id,
              details: {
                source: "external_chat",
                endpointId: endpoint.id,
                provider: endpoint.provider,
                conversationId: conversation.id,
                publicationId: publication.id,
                providerMessageId: event.event.messageId,
                interactionId: resolved.id,
                interactionKind: resolved.kind,
                interactionStatus: resolved.status,
                resolutionActorKind: "user",
                answeredQuestionCount: answers.length,
              },
            });
          },
        },
      );
    } catch (error) {
      if (options.isExternalActionAuthorizationChange(error)) return input.deny();
      const [current] = await db
        .select({ interactionStatus: issueThreadInteractions.status, actionStatus: chatActions.status })
        .from(issueThreadInteractions)
        .innerJoin(chatActions, eq(chatActions.id, actionBinding.id))
        .where(eq(issueThreadInteractions.id, interaction.id));
      // Committed, and only a later best-effort step failed; or a second tap
      // lost to the first one.
      if (current?.actionStatus !== "processed") {
        const status = errorStatus(error);
        if ((current && current.interactionStatus !== "pending") || status === 403 || status === 409) return input.deny();
        if (status === 422) return options.sendCallbackAlert(endpoint, event, TELEGRAM_ANSWERS_NOT_ACCEPTED_NOTICE);
        throw error;
      }
    }
    options.scheduleMessageProcessing(async () => {
      await options.processPendingPublications();
    });
    options.scheduleMessageProcessing(async () => {
      await options.questionResponses.deliver(interaction.id);
    });
  }

  /** Whether a reply to the card is an answer now, or was already stored as one. */
  async function replyIsAnswer(input: {
    endpoint: EndpointRow;
    publicationId: string;
    interaction: AskUserQuestionsInteraction;
    messageId: string;
  }): Promise<boolean> {
    const state = await loadState(input);
    return cardState.hasAppliedCallback(state, replyCallbackId(input.messageId)) ||
      wizardTextQuestion(input.interaction, state) !== null;
  }

  async function handleWizardReply(input: {
    endpoint: EndpointRow;
    event: ChatSdkMessageCallbackEvent;
    conversation: ConversationRow;
    publication: PublicationRow;
    seed: string;
    principal: LinkedPrincipal;
    interaction: AskUserQuestionsInteraction;
    notify: (text: string, suffix: string) => Promise<void>;
    deny: () => Promise<void>;
  }): Promise<void> {
    const { endpoint, event, conversation, publication, principal, interaction, notify } = input;
    const { message } = event;
    if (!mayAnswer(interaction, principal.userId)) return input.deny();
    if (!publication.providerMessageId) return notify("The card is still being sent. Reply to it again in a moment.", "not_ready");
    const callbackId = replyCallbackId(message.id);
    const state = await loadState({ endpoint, publicationId: publication.id });
    const actor = actorOf(principal);
    let value = "";
    let question = wizardTextQuestion(interaction, state);
    if (!cardState.hasAppliedCallback(state, callbackId)) {
      if (state.wizard?.owner && state.wizard.owner.principalId !== actor.principalId) {
        return notify(TELEGRAM_CARD_OTHER_PERSON_NOTICE, "other_person");
      }
      if (!question) return notify("Use the buttons on the card to answer.", "buttons");
      const problem = telegramReplyTextProblem(message);
      if (problem) return notify(problem, "invalid");
      const validation = await validateTelegramQuestionTextAnswer(interaction, question, message.text);
      if (!validation.ok || !validation.value) {
        return notify(
          `${validation.ok ? "An answer is required." : validation.error} Reply directly to the question message to try again.`,
          "invalid",
        );
      }
      value = validation.value;
    }
    const sentSeconds = (message.raw as { date?: unknown } | null | undefined)?.date;
    let outcome: Awaited<ReturnType<typeof changeCard>>;
    try {
      outcome = await changeCard(
        { endpoint, conversation, publication, interaction, seed: input.seed, messageId: publication.providerMessageId },
        callbackId,
        (current) => applyWizardText(interaction, current, {
          questionId: question?.id ?? "",
          text: value,
          sentAt: typeof sentSeconds === "number" ? sentSeconds * 1_000 : null,
        }, actor, Date.now()),
      );
    } catch (error) {
      if (!(error instanceof TelegramWizardRefusal)) throw error;
      return notify(
        error.reason === "other_person"
          ? TELEGRAM_CARD_OTHER_PERSON_NOTICE
          : "The card had already moved to another question, so your reply was not used. Check the card and reply again.",
        "refused",
      );
    }
    if (outcome.status === "busy" || (outcome.status === "failed" && outcome.rolledBack)) {
      return notify("Could not update the card, so your reply was not saved. Please send it again.", "not_saved");
    }
    // Lasts longer than the card's own record of applied replies, so a late
    // webhook retry is never read as an ordinary message.
    await db.insert(chatActions).values({
      companyId: endpoint.companyId,
      endpointId: endpoint.id,
      conversationId: conversation.id,
      principalId: principal.principal.id,
      kind: "telegram_reply_question_dedupe",
      providerActionId: `telegram_reply_processed:${message.id}`,
      payload: { version: 1, interactionId: interaction.id, publicationId: publication.id, replyMessageId: message.id },
      status: "processed",
    }).onConflictDoNothing();
    if (outcome.status === "failed") {
      await notify("Your answer was saved, but the card could not be updated. Tap any button on it to refresh it.", "saved");
    }
  }

  return { handleWizardTap, handleWizardReply, replyIsAnswer };
}
