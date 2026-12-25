import { Actions, Button, Card, CardText, LinkButton, type CardElement } from "chat";
import type { chatActions } from "@paperclipai/db";
import type {
  AskUserQuestionsInteraction,
  AskUserQuestionsQuestion,
  IssueThreadInteraction,
  SafeChatPublicationPayload,
} from "@paperclipai/shared";
import { parseQuestionInteractionAnswers } from "../../question-interaction-answers.js";
import type { TelegramWizardDraft } from "./question-wizard.js";

export const TELEGRAM_INLINE_PAGE_SIZE = 6;
export const TELEGRAM_UNPAGINATED_MAX_OPTIONS = 8;

export interface TelegramCardState {
  page: number;
  selectedActionIds?: string[];
  appliedCallbacks?: string[];
  /** Draft answers and position of a question wizard card. */
  wizard?: TelegramWizardDraft;
}

export function nativeTelegramTextQuestion(
  interaction: IssueThreadInteraction,
): AskUserQuestionsQuestion | null {
  if (interaction.kind !== "ask_user_questions") return null;
  if (interaction.payload.questions.length !== 1) return null;
  const question = interaction.payload.questions[0];
  if (!question) return null;
  const nonFreeTextOptions = question.options.filter((option) => !option.freeText);
  return nonFreeTextOptions.length === 0 ? question : null;
}

export function telegramTextQuestionInstructions(
  interaction: AskUserQuestionsInteraction,
  question: AskUserQuestionsQuestion,
): string {
  const source = interaction.payload.questionSet?.questions.find(
    (item) => item.id === question.id,
  );
  const parts: string[] = [];
  if (source?.initialText?.trim()) {
    parts.push(`Suggested starting text: ${source.initialText.trim()}`);
  }
  const validation = source?.textValidation;
  if (validation) {
    const hints: string[] = [];
    if (validation.inputType === "integer") hints.push("whole number");
    else if (validation.inputType === "number") hints.push("number");
    if (validation.minimum !== undefined && validation.maximum !== undefined) {
      hints.push(`between ${validation.minimum} and ${validation.maximum}`);
    } else if (validation.minimum !== undefined) {
      hints.push(`at least ${validation.minimum}`);
    } else if (validation.maximum !== undefined) {
      hints.push(`at most ${validation.maximum}`);
    }
    if (validation.minLength !== undefined && validation.maxLength !== undefined) {
      hints.push(`${validation.minLength}–${validation.maxLength} characters`);
    } else if (validation.minLength !== undefined) {
      hints.push(`at least ${validation.minLength} characters`);
    } else if (validation.maxLength !== undefined) {
      hints.push(`at most ${validation.maxLength} characters`);
    }
    if (validation.pattern) {
      hints.push(`matching pattern ${validation.pattern}`);
    }
    if (hints.length) {
      parts.push(`Format: ${hints.join(", ")}.`);
    }
  }
  parts.push("Reply directly to this message in Telegram to answer.");
  return parts.join("\n\n");
}

export async function validateTelegramQuestionTextAnswer(
  interaction: AskUserQuestionsInteraction,
  question: AskUserQuestionsQuestion,
  rawText: string,
): Promise<{ ok: true; value: string } | { ok: false; error: string }> {
  const value = rawText.trim();
  const source = interaction.payload.questionSet?.questions.find(
    (item) => item.id === question.id,
  );
  const required = source?.required ?? question.required !== false;
  if (!value) {
    if (required) {
      return { ok: false, error: "An answer is required." };
    }
    return { ok: true, value: "" };
  }
  if (!interaction.payload.questionSet) return { ok: true, value };
  try {
    await parseQuestionInteractionAnswers(
      // Check this answer alone: other questions of the card may still be open.
      {
        ...interaction.payload.questionSet,
        questions: interaction.payload.questionSet.questions.filter((item) => item.id === question.id),
      },
      [{ questionId: question.id, optionIds: [], otherText: value }],
      interaction.payload.questions,
    );
    return { ok: true, value };
  } catch (error) {
    return { ok: false, error: answerProblem(error) };
  }
}

/** Turns "/response/answers/port: must be at least 1" into a sentence for the person. */
function answerProblem(error: unknown): string {
  if (!(error instanceof Error) || !error.message.trim()) return "Invalid answer.";
  const path = (error as { path?: unknown }).path;
  const message = error.message.trim();
  return typeof path === "string" && message.startsWith(`${path}: `)
    ? `Your answer ${message.slice(path.length + 2)}.`
    : message;
}

/**
 * Telegram groups and DMs render one shared inline-keyboard message per
 * publication, so pagination and toggle selections belong to the publication
 * itself (matching what is visibly checked on the shared card).
 */
export function telegramCardStateKey(publicationId: string): string {
  return `telegram:card-state:${publicationId}`;
}

export function buildTelegramInteractionActionRows(input: {
  companyId: string;
  endpointId: string;
  conversationId: string;
  publicationId: string;
  interactionId: string;
  expiresAt: string;
  paginationTokens: { prevActionId: string; nextActionId: string } | null;
  customAnswer: { actionId: string; questionId: string } | null;
  multiToggleTokens: string[];
  textQuestionId: string | null;
  rejectReason: { actionId: string; rejectActionId: string } | null;
}): Array<typeof chatActions.$inferInsert> {
  const rows: Array<typeof chatActions.$inferInsert> = [];
  if (input.paginationTokens) {
    rows.push(
      {
        companyId: input.companyId,
        endpointId: input.endpointId,
        conversationId: input.conversationId,
        kind: "telegram_card_control",
        providerActionId: input.paginationTokens.prevActionId,
        payload: {
          version: 1,
          control: "page_prev",
          publicationId: input.publicationId,
          interactionId: input.interactionId,
          expiresAt: input.expiresAt,
        },
        status: "issued",
      },
      {
        companyId: input.companyId,
        endpointId: input.endpointId,
        conversationId: input.conversationId,
        kind: "telegram_card_control",
        providerActionId: input.paginationTokens.nextActionId,
        payload: {
          version: 1,
          control: "page_next",
          publicationId: input.publicationId,
          interactionId: input.interactionId,
          expiresAt: input.expiresAt,
        },
        status: "issued",
      },
    );
  }
  if (input.customAnswer) {
    rows.push({
      companyId: input.companyId,
      endpointId: input.endpointId,
      conversationId: input.conversationId,
      kind: "telegram_card_control",
      providerActionId: input.customAnswer.actionId,
      payload: {
        version: 1,
        control: "custom_answer",
        publicationId: input.publicationId,
        interactionId: input.interactionId,
        questionId: input.customAnswer.questionId,
        expiresAt: input.expiresAt,
      },
      status: "issued",
    });
  }
  if (input.rejectReason) {
    rows.push({
      companyId: input.companyId,
      endpointId: input.endpointId,
      conversationId: input.conversationId,
      kind: "telegram_card_control",
      providerActionId: input.rejectReason.actionId,
      payload: {
        version: 1,
        control: "reject_reason",
        publicationId: input.publicationId,
        interactionId: input.interactionId,
        rejectActionId: input.rejectReason.rejectActionId,
        expiresAt: input.expiresAt,
      },
      status: "issued",
    });
  }
  for (const toggleToken of input.multiToggleTokens) {
    rows.push({
      companyId: input.companyId,
      endpointId: input.endpointId,
      conversationId: input.conversationId,
      kind: "telegram_card_control",
      providerActionId: toggleToken,
      payload: {
        version: 1,
        control: "toggle",
        publicationId: input.publicationId,
        interactionId: input.interactionId,
        optionToken: toggleToken,
        expiresAt: input.expiresAt,
      },
      status: "issued",
    });
  }
  if (input.textQuestionId) {
    rows.push({
      companyId: input.companyId,
      endpointId: input.endpointId,
      conversationId: input.conversationId,
      kind: "telegram_reply_question",
      providerActionId: `telegram_reply:${input.publicationId}`,
      payload: {
        version: 1,
        publicationId: input.publicationId,
        interactionId: input.interactionId,
        questionId: input.textQuestionId,
        mode: "text",
        expiresAt: input.expiresAt,
      },
      status: "issued",
    });
  }
  return rows;
}

export function defaultSelectionTokens(
  selection: NonNullable<NonNullable<SafeChatPublicationPayload["card"]>["selection"]>,
): string[] {
  return selection.options
    .filter((option) => option.selected === true)
    .map((option) => option.actionId);
}

const TELEGRAM_CARD_BODY_MAX_CHARS = 3_200;

/** Telegram's 4096-character message limit, less room for a page line and spacing. */
const TELEGRAM_CARD_RENDERED_MAX_CHARS = 4_000;
const TELEGRAM_CARD_SHORTENED_NOTE =
  "This text is shortened here. Read all of it in Paperclip before you decide.";

/** Length after the adapter escapes Markdown punctuation, which it then cuts at 4096. */
function telegramRenderedLength(text: string): number {
  return text.length + (text.match(/[\\_*[\]()~`>#+\-=|{}.!]/g)?.length ?? 0);
}

/** Whether a card is shown whole, leaving `reserve` characters for text added later. */
export function telegramCardTextFits(title: string, body: string, reserve = 0): boolean {
  return Array.from(body).length + reserve <= TELEGRAM_CARD_BODY_MAX_CHARS &&
    telegramRenderedLength(title) + telegramRenderedLength(body) + reserve <= TELEGRAM_CARD_RENDERED_MAX_CHARS;
}

/**
 * Why a confirmation must be decided in Paperclip. Checked when the card is
 * made and again on every tap, so a button sent by an older release is refused.
 */
export function telegramConfirmationNeedsPaperclip(
  interaction: IssueThreadInteraction,
  card: { title: string; body?: string } | null | undefined,
): "access_approval" | "too_long" | null {
  if (interaction.kind !== "request_confirmation" && interaction.kind !== "request_checkbox_confirmation") return null;
  if (interaction.kind === "request_confirmation" && interaction.payload.projectGitAuthorization !== undefined) {
    return "access_approval";
  }
  // Nobody may decide on text they could not read.
  return card && telegramCardTextFits(card.title, card.body ?? "") ? null : "too_long";
}

const TELEGRAM_BUTTON_LABEL_MAX_CHARS = 80;

/**
 * Whether a card with one question must be answered in Paperclip, because the
 * question or its choices cannot be read in full. Checked when the card is
 * made and again on every tap and reply, so a card sent by an older release is
 * refused. Question wizard cards check each of their own steps instead.
 */
export function telegramQuestionNeedsPaperclip(
  interaction: IssueThreadInteraction,
  card: { title: string; body?: string } | null | undefined,
): boolean {
  if (interaction.kind !== "ask_user_questions" || interaction.payload.questions.length !== 1) return false;
  if (!card || !telegramCardTextFits(card.title, card.body ?? "")) return true;
  // The text lists long choices whole, but their buttons are cut. Two buttons
  // that read the same after the cut cannot be told apart.
  const labels = new Set(interaction.payload.questions[0]!.options.map((option) => option.label));
  const visible = TELEGRAM_BUTTON_LABEL_MAX_CHARS - "☐ ".length - 1;
  return new Set([...labels].map((label) => label.slice(0, visible))).size < labels.size;
}

/** Never cuts silently: a shortened card says so and points to Paperclip. */
function clampTelegramCardBody(title: string, body: string): string {
  if (telegramCardTextFits(title, body)) return body;
  const points = Array.from(body);
  let end = Math.min(points.length, TELEGRAM_CARD_BODY_MAX_CHARS);
  for (;;) {
    const shortened = `${points.slice(0, end).join("").trimEnd()}…\n\n${TELEGRAM_CARD_SHORTENED_NOTE}`;
    if (end <= 0 || telegramCardTextFits(title, shortened)) return shortened;
    end -= 50;
  }
}

/**
 * Renders a Paperclip SafeChatPublicationPayload as a Telegram CardElement
 * whose inline-keyboard buttons strictly obey Telegram's 64-byte callback_data
 * limit (opaque `pcq:` action IDs with `value: undefined`).
 */
export function telegramPublicationCard(
  payload: SafeChatPublicationPayload,
  state?: TelegramCardState,
): CardElement | null {
  const card = payload.card;
  if (!card) return null;
  const children: CardElement["children"] = [];
  if (card.body) children.push(CardText(clampTelegramCardBody(card.title, card.body)));

  const selection = card.selection;
  const footerActions = (card.actions ?? []).map((action) =>
    action.type === "callback"
      ? Button({
          id: action.actionId,
          label: action.label,
          style: action.style ?? "default",
          value: undefined,
        })
      : LinkButton({ label: action.label, url: action.url }),
  );

  if (selection) {
    const paginated =
      selection.options.length > TELEGRAM_UNPAGINATED_MAX_OPTIONS &&
      Boolean(selection.prevActionId && selection.nextActionId);
    const pageSize = paginated
      ? TELEGRAM_INLINE_PAGE_SIZE
      : selection.options.length;
    const pageCount = Math.max(1, Math.ceil(selection.options.length / pageSize));
    const page = Math.max(0, Math.min(state?.page ?? 0, pageCount - 1));
    const slice = selection.options.slice(
      page * pageSize,
      (page + 1) * pageSize,
    );
    const selectedSet = new Set(
      state?.selectedActionIds ?? defaultSelectionTokens(selection),
    );

    if (paginated) {
      children.push(
        CardText(
          `Page ${page + 1} of ${pageCount} (${selection.options.length} options)`,
        ),
      );
    }

    for (const option of slice) {
      const prefix = selection.multiple
        ? selectedSet.has(option.actionId)
          ? "☑ "
          : "☐ "
        : "";
      children.push(
        Actions([
          Button({
            id: option.actionId,
            label: `${prefix}${option.label}`.slice(0, TELEGRAM_BUTTON_LABEL_MAX_CHARS),
            style: "default",
            value: undefined,
          }),
        ]),
      );
    }

    if (paginated && selection.prevActionId && selection.nextActionId) {
      const navButtons = [];
      if (page > 0) {
        navButtons.push(
          Button({
            id: selection.prevActionId,
            label: `← Previous (${page}/${pageCount})`,
            style: "default",
            value: undefined,
          }),
        );
      }
      if (page < pageCount - 1) {
        navButtons.push(
          Button({
            id: selection.nextActionId,
            label: `Next (${page + 2}/${pageCount}) →`,
            style: "default",
            value: undefined,
          }),
        );
      }
      if (navButtons.length) children.push(Actions(navButtons));
    }

    const submitRow = [];
    if (selection.multiple) {
      submitRow.push(
        Button({
          id: selection.actionId,
          label: selection.submitLabel ?? "Submit",
          style: "primary",
          value: undefined,
        }),
      );
    }
    submitRow.push(...footerActions);
    if (submitRow.length) {
      for (let i = 0; i < submitRow.length; i += 2) {
        children.push(Actions(submitRow.slice(i, i + 2)));
      }
    }
  } else if (footerActions.length) {
    if (footerActions.length <= 2) {
      children.push(Actions(footerActions));
    } else {
      for (const actionButton of footerActions) {
        children.push(Actions([actionButton]));
      }
    }
  }

  return Card({ title: card.title, children });
}

export function telegramReplyToMessageId(raw: unknown): string | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const message = raw as {
    chat?: { id?: unknown };
    reply_to_message?: { message_id?: unknown };
  };
  const chatId = message.chat?.id;
  const replyId = message.reply_to_message?.message_id;
  if (
    typeof replyId !== "number" ||
    !Number.isSafeInteger(replyId) ||
    replyId <= 0
  ) {
    return null;
  }
  const normalizedChatId =
    typeof chatId === "number" && Number.isSafeInteger(chatId)
      ? String(chatId)
      : typeof chatId === "string" && /^-?\d+$/.test(chatId)
        ? chatId
        : null;
  return normalizedChatId ? `${normalizedChatId}:${replyId}` : null;
}
