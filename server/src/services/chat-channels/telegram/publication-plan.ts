import type { chatActions } from "@paperclipai/db";
import type {
  AskUserQuestionsQuestion,
  IssueThreadInteraction,
  SafeExternalChatCardAction,
} from "@paperclipai/shared";
import { projectSafeChatPublication } from "../../chat-publication-projection.js";
import {
  TELEGRAM_UNPAGINATED_MAX_OPTIONS,
  buildTelegramInteractionActionRows,
  nativeTelegramTextQuestion,
  telegramConfirmationNeedsPaperclip,
  telegramQuestionNeedsPaperclip,
  telegramTextQuestionInstructions,
} from "./interaction-cards.js";
import { planTelegramQuestionWizard, type TelegramQuestionWizardPlan } from "./question-wizard.js";

export const TELEGRAM_CALLBACK_DATA_LIMIT_BYTES = 64;

export function telegramChatSdkCallbackData(
  actionId: string,
  value?: string,
): string {
  return `chat:${JSON.stringify({
    a: actionId,
    ...(typeof value === "string" ? { v: value } : {}),
  })}`;
}

export function telegramCallbackDataByteLength(
  actionId: string,
  value?: string,
): number {
  return Buffer.byteLength(
    telegramChatSdkCallbackData(actionId, value),
    "utf8",
  );
}

export interface TelegramInteractionPublicationPlan {
  readonly textQuestion: AskUserQuestionsQuestion | null;
  readonly inlineSelectionThreshold: number;
  readonly customAnswerActionId: string | null;
  /** Set for question cards that no single native card can answer. */
  readonly wizard: TelegramQuestionWizardPlan | null;
  /** The visible Reject button of a confirmation that needs a reason. */
  readonly rejectReasonActionId: string | null;
  formatBody: (baseBody: string) => string;
  /** Non-null when a card with this text must be a link, and why. */
  needsPaperclip: (title: string, body: string) => "access_approval" | "too_long" | null;
  planPaginationTokens: (
    selectionOptionCount: number,
  ) => { prevActionId: string; nextActionId: string } | null;
  assertActionDataLimits: (actionIds: readonly string[]) => void;
  extraCallbackActions: (input: {
    taskUrl: string | null;
  }) => SafeExternalChatCardAction[];
  buildActionRows: (input: {
    companyId: string;
    endpointId: string;
    conversationId: string;
    publicationId: string;
    interactionId: string;
    expiresAt: string;
    paginationTokens: { prevActionId: string; nextActionId: string } | null;
    multiToggleTokens: string[];
    /** Opaque id of the ledger action that records a rejection with its reason. */
    rejectActionId: string | null;
  }) => Array<typeof chatActions.$inferInsert>;
}

/**
 * Encapsulates Telegram-specific interaction publication planning (reply-based
 * text questions, inline pagination, 64-byte callback_data guard, custom
 * "Other…" prompt actions, question wizards, rejection reasons, and stateful card action rows) so the shared
 * publication pipeline remains provider-neutral.
 */
export function planTelegramInteractionPublication(input: {
  interaction: IssueThreadInteraction;
  supportsActions: boolean;
  customQuestion: AskUserQuestionsQuestion | null;
  /** A one-question card already answers this interaction with buttons. */
  hasNativeQuestion: boolean;
  /** The interaction is a confirmation that Telegram may settle once a reason is given. */
  needsRejectReason: boolean;
  taskUrl: string | null;
  createActionToken: () => string;
  /** The card cannot be answered in Telegram: plan no buttons and no replies. */
  linkOnly?: boolean;
}): TelegramInteractionPublicationPlan {
  const { interaction, customQuestion, createActionToken } = input;
  const supportsActions = input.supportsActions && !input.linkOnly;
  const textQuestion =
    interaction.kind === "ask_user_questions" && !input.linkOnly
      ? nativeTelegramTextQuestion(interaction)
      : null;
  const customAnswerActionId =
    customQuestion && supportsActions ? createActionToken() : null;
  const wizard = supportsActions && !input.hasNativeQuestion && !textQuestion
    ? planTelegramQuestionWizard(interaction, input.taskUrl)
    : null;
  const rejectReasonActionId = supportsActions && input.needsRejectReason ? createActionToken() : null;

  return {
    textQuestion,
    inlineSelectionThreshold: TELEGRAM_UNPAGINATED_MAX_OPTIONS,
    customAnswerActionId,
    wizard,
    rejectReasonActionId,
    formatBody: (baseBody) =>
      textQuestion && interaction.kind === "ask_user_questions"
        ? [baseBody, telegramTextQuestionInstructions(interaction, textQuestion)]
            .filter(Boolean)
            .join("\n\n")
        : baseBody,
    // Judge the text people are sent, which sanitizing may lengthen.
    needsPaperclip: (title, body) => {
      const { card } = projectSafeChatPublication({
        classification: "external",
        source: "issue_interaction",
        text: title,
        interaction: { id: interaction.id, card: { kind: "confirmation", title, body } },
      });
      if (input.hasNativeQuestion || textQuestion) {
        return telegramQuestionNeedsPaperclip(interaction, card) ? "too_long" : null;
      }
      return telegramConfirmationNeedsPaperclip(interaction, card);
    },
    planPaginationTokens: (selectionOptionCount) =>
      selectionOptionCount > TELEGRAM_UNPAGINATED_MAX_OPTIONS
        ? {
            prevActionId: createActionToken(),
            nextActionId: createActionToken(),
          }
        : null,
    assertActionDataLimits: (actionIds) => {
      if (
        actionIds.some(
          (actionId) =>
            telegramCallbackDataByteLength(actionId) >
            TELEGRAM_CALLBACK_DATA_LIMIT_BYTES,
        )
      ) {
        throw new Error("Generated Telegram question action exceeds 64 bytes");
      }
    },
    extraCallbackActions: ({ taskUrl }) => [
      ...(customAnswerActionId
        ? [
            {
              type: "callback" as const,
              actionId: customAnswerActionId,
              label: "Other…",
              style: "default" as const,
            },
          ]
        : []),
      ...(taskUrl
        ? [
            {
              type: "link" as const,
              label: "Open in Paperclip",
              url: taskUrl,
            },
          ]
        : []),
    ],
    buildActionRows: ({
      companyId,
      endpointId,
      conversationId,
      publicationId,
      interactionId,
      expiresAt,
      paginationTokens,
      multiToggleTokens,
      rejectActionId,
    }) => wizard
      ? wizard.buildActionRows({ companyId, endpointId, conversationId, publicationId, interactionId, expiresAt })
      : buildTelegramInteractionActionRows({
        companyId,
        endpointId,
        conversationId,
        publicationId,
        interactionId,
        expiresAt,
        paginationTokens,
        customAnswer:
          customAnswerActionId && customQuestion
            ? { actionId: customAnswerActionId, questionId: customQuestion.id }
            : null,
        multiToggleTokens,
        textQuestionId: textQuestion?.id ?? null,
        rejectReason: rejectReasonActionId && rejectActionId
          ? { actionId: rejectReasonActionId, rejectActionId }
          : null,
      }),
  };
}
