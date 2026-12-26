import { createHash, createHmac, randomBytes } from "node:crypto";
import type { chatActions } from "@paperclipai/db";
import {
  ONBOARDING_WELCOME_CHOICE_KEY_PREFIX,
  type AskUserQuestionsAnswer,
  type AskUserQuestionsInteraction,
  type AskUserQuestionsQuestion,
  type AskUserQuestionsQuestionOption,
  type IssueThreadInteraction,
  type SafeChatPublicationPayload,
  type SafeExternalChatCardAction,
} from "@paperclipai/shared";
import { projectSafeChatPublication } from "../../chat-publication-projection.js";
import { TelegramCardInputRefusal } from "./card-state.js";
import {
  TELEGRAM_INLINE_PAGE_SIZE,
  TELEGRAM_UNPAGINATED_MAX_OPTIONS,
  telegramCardTextFits,
  telegramTextQuestionInstructions,
  type TelegramCardState,
} from "./interaction-cards.js";

/**
 * One Telegram message that steps through the questions of a card, collects a
 * draft, and submits every answer together. This module is pure: it knows the
 * steps, the draft transitions and the rendering. `question-wizard-actions.ts`
 * owns authorization, persistence and Telegram calls.
 */

const MAX_QUESTIONS = 20;
const MAX_OPTIONS_PER_QUESTION = 100;
const MAX_TOTAL_OPTIONS = 300;
const LISTED_LABEL_LENGTH = 60;
const EXCERPT_LENGTH = 200;
/** Room kept on every step for the current answer, which is unknown when the card is sent. */
const CURRENT_ANSWER_RESERVE = 2 * EXCERPT_LENGTH + 120;
const SUMMARY_BUDGET = 2_600;

export interface TelegramWizardAnswer {
  optionIds: string[];
  otherText?: string;
}

export interface TelegramWizardDraft {
  /** The only person whose taps and replies may change or submit this draft. */
  owner: { principalId: string; userId: string } | null;
  /** Index of the question on screen; the number of questions means the summary. */
  step: number;
  /** When this step was opened. A reply sent earlier was meant for another step. */
  stepOpenedAt: number;
  /** The summary opened this question, so finishing it returns there. */
  editing: boolean;
  /** "Write my own answer" was tapped: the next reply is the answer. */
  writing: boolean;
  answers: Record<string, TelegramWizardAnswer>;
}

export type TelegramWizardActor = { principalId: string; userId: string };

export type TelegramWizardAction =
  | { type: "option"; questionId: string; optionId: string }
  | { type: "next" | "skip" | "back" | "write" | "stop_writing" | "clear_text"; questionId: string }
  | { type: "page_prev" | "page_next" | "change"; questionId: string }
  | { type: "summary_page_prev" | "summary_page_next" | "summary_back" | "submit" }
  /** Internal: draw the current step again. Never issued as a button. */
  | { type: "redraw" };

export type TelegramWizardRefusalReason =
  | "other_person"
  | "answer_required"
  | "text_not_expected"
  | "text_too_early";

/** Thrown inside a state update so that a refused tap or reply writes nothing. */
export class TelegramWizardRefusal extends TelegramCardInputRefusal {
  constructor(readonly reason: TelegramWizardRefusalReason) {
    super(`Telegram question wizard refused the input: ${reason}`);
    this.name = "TelegramWizardRefusal";
  }
}

const canonicalQuestion = (interaction: AskUserQuestionsInteraction, question: AskUserQuestionsQuestion) =>
  interaction.payload.questionSet?.questions.find((item) => item.id === question.id);

const choicesOf = (question: AskUserQuestionsQuestion) => question.options.filter((option) => !option.freeText);

export function wizardQuestionRequired(interaction: AskUserQuestionsInteraction, question: AskUserQuestionsQuestion) {
  return canonicalQuestion(interaction, question)?.required ?? question.required !== false;
}

export function wizardQuestionAllowsText(interaction: AskUserQuestionsInteraction, question: AskUserQuestionsQuestion) {
  return question.allowOther === true ||
    question.options.some((option) => option.freeText === true) ||
    canonicalQuestion(interaction, question)?.customAnswer?.enabled === true;
}

const hasAnswer = (answer: TelegramWizardAnswer | undefined) =>
  Boolean(answer && (answer.optionIds.length > 0 || answer.otherText?.trim()));

function newDraft(owner: TelegramWizardActor | null, now: number): TelegramWizardDraft {
  return { owner, step: 0, stepOpenedAt: now, editing: false, writing: false, answers: {} };
}

/**
 * `selectedActionIds` carries a fingerprint of the draft, so the existing
 * confirmed-render bookkeeping can prove which draft is visible on the card.
 */
function wizardState(wizard: TelegramWizardDraft, page: number, previous?: TelegramCardState): TelegramCardState {
  const fingerprint = createHash("sha256")
    .update(JSON.stringify([
      wizard.owner?.principalId ?? null,
      wizard.step,
      Object.entries(wizard.answers).sort(([left], [right]) => (left < right ? -1 : 1)),
    ]))
    .digest("hex")
    .slice(0, 32);
  return {
    ...(previous?.appliedCallbacks ? { appliedCallbacks: previous.appliedCallbacks } : {}),
    page,
    selectedActionIds: [`wizard:${fingerprint}`],
    wizard,
  };
}

export function initialWizardState(): TelegramCardState {
  return wizardState(newDraft(null, 0), 0);
}

function requireOwnedDraft(state: TelegramCardState, actor: TelegramWizardActor, now: number): TelegramWizardDraft {
  const draft = state.wizard ?? newDraft(null, 0);
  if (!draft.owner) return { ...draft, owner: { principalId: actor.principalId, userId: actor.userId } };
  if (draft.owner.principalId !== actor.principalId) throw new TelegramWizardRefusal("other_person");
  // The Telegram account now belongs to another Paperclip user: never submit
  // the previous user's draft under the new name.
  if (draft.owner.userId !== actor.userId) return newDraft({ principalId: actor.principalId, userId: actor.userId }, now);
  return draft;
}

/** Applies one tap. A tap for a step that is no longer on screen changes nothing. */
export function applyWizardAction(
  interaction: AskUserQuestionsInteraction,
  state: TelegramCardState,
  action: Exclude<TelegramWizardAction, { type: "submit" }>,
  actor: TelegramWizardActor,
  now: number,
): TelegramCardState {
  const questions = interaction.payload.questions;
  const draft = requireOwnedDraft(state, actor, now);
  const open = (step: number, change: Partial<TelegramWizardDraft> = {}, page = 0) =>
    wizardState({ ...draft, editing: false, ...change, step, writing: false, stepOpenedAt: now }, page, state);
  const stay = (change: Partial<TelegramWizardDraft> = {}, page = state.page) =>
    wizardState({ ...draft, ...change }, page, state);

  if (action.type === "redraw") return stay();
  if (draft.step >= questions.length) {
    if (action.type === "summary_back") return open(questions.length - 1);
    if (action.type === "summary_page_prev") return stay({}, Math.max(0, state.page - 1));
    if (action.type === "summary_page_next") {
      return stay({}, Math.min(Math.ceil(questions.length / TELEGRAM_INLINE_PAGE_SIZE) - 1, state.page + 1));
    }
    if (action.type === "change") {
      const target = questions.findIndex((question) => question.id === action.questionId);
      return target >= 0 ? open(target, { editing: true }) : stay();
    }
    return stay();
  }

  const question = questions[draft.step]!;
  if (!("questionId" in action) || action.type === "change" || action.questionId !== question.id) return stay();
  const current = draft.answers[question.id];
  const withAnswer = (answer: TelegramWizardAnswer | null) => {
    const { [question.id]: _previous, ...others } = draft.answers;
    return answer && hasAnswer(answer) ? { ...others, [question.id]: answer } : others;
  };
  const finish = (answers = draft.answers) =>
    open(draft.editing ? questions.length : draft.step + 1, { answers });
  const requireAnswer = () => {
    if (wizardQuestionRequired(interaction, question) && !hasAnswer(current)) {
      throw new TelegramWizardRefusal("answer_required");
    }
  };

  switch (action.type) {
    case "option": {
      if (!choicesOf(question).some((option) => option.id === action.optionId)) return stay();
      if (question.selectionMode === "single") return finish(withAnswer({ optionIds: [action.optionId] }));
      const selected = current?.optionIds ?? [];
      const optionIds = selected.includes(action.optionId)
        ? selected.filter((id) => id !== action.optionId)
        : [...selected, action.optionId];
      return stay({ answers: withAnswer({ ...current, optionIds }) });
    }
    case "next":
      requireAnswer();
      return finish();
    case "skip":
      return wizardQuestionRequired(interaction, question) ? stay() : finish(withAnswer(null));
    case "back":
      if (draft.editing) {
        requireAnswer();
        return open(questions.length);
      }
      return draft.step > 0 ? open(draft.step - 1) : stay();
    case "write":
      return wizardQuestionAllowsText(interaction, question)
        ? stay({ writing: true, stepOpenedAt: now })
        : stay();
    case "stop_writing":
      return stay({ writing: false });
    case "clear_text":
      return stay({ answers: withAnswer(current ? { optionIds: current.optionIds } : null) });
    case "page_prev":
      return stay({}, Math.max(0, state.page - 1));
    case "page_next":
      return stay({}, Math.min(
        Math.max(1, Math.ceil(choicesOf(question).length / TELEGRAM_INLINE_PAGE_SIZE)) - 1,
        state.page + 1,
      ));
  }
}

/** The question whose answer the next reply is, or null while the card shows buttons only. */
export function wizardTextQuestion(
  interaction: AskUserQuestionsInteraction,
  state: TelegramCardState,
): AskUserQuestionsQuestion | null {
  const question = interaction.payload.questions[state.wizard?.step ?? 0];
  if (!question || !wizardQuestionAllowsText(interaction, question)) return null;
  return state.wizard?.writing || choicesOf(question).length === 0 ? question : null;
}

/** Stores an already validated written answer for the question on screen. */
export function applyWizardText(
  interaction: AskUserQuestionsInteraction,
  state: TelegramCardState,
  input: { questionId: string; text: string; sentAt: number | null },
  actor: TelegramWizardActor,
  now: number,
): TelegramCardState {
  const draft = requireOwnedDraft(state, actor, now);
  const owned = { ...state, wizard: draft };
  const question = wizardTextQuestion(interaction, owned);
  if (!question) throw new TelegramWizardRefusal("text_not_expected");
  // Telegram dates have one-second precision, so compare whole seconds.
  if (
    question.id !== input.questionId ||
    (input.sentAt !== null && Math.floor(input.sentAt / 1_000) < Math.floor(draft.stepOpenedAt / 1_000))
  ) {
    throw new TelegramWizardRefusal("text_too_early");
  }
  const multiple = question.selectionMode === "multi" && choicesOf(question).length > 0;
  const answers = {
    ...draft.answers,
    [question.id]: {
      optionIds: multiple ? draft.answers[question.id]?.optionIds ?? [] : [],
      otherText: input.text,
    },
  };
  if (multiple) return wizardState({ ...draft, answers, writing: false }, state.page, state);
  return wizardState({
    ...draft,
    answers,
    step: draft.editing ? interaction.payload.questions.length : draft.step + 1,
    editing: false,
    writing: false,
    stepOpenedAt: now,
  }, 0, state);
}

/** Every answer in question order, or null unless the complete summary is on screen for this person. */
export function wizardAnswersToSubmit(
  interaction: AskUserQuestionsInteraction,
  state: TelegramCardState,
  actor: TelegramWizardActor,
): AskUserQuestionsAnswer[] | null {
  const draft = state.wizard;
  const questions = interaction.payload.questions;
  if (
    !draft?.owner ||
    draft.owner.principalId !== actor.principalId ||
    draft.owner.userId !== actor.userId ||
    draft.step !== questions.length ||
    questions.some((question) => wizardQuestionRequired(interaction, question) && !hasAnswer(draft.answers[question.id]))
  ) return null;
  return questions.flatMap((question) => {
    const answer = draft.answers[question.id];
    return answer && hasAnswer(answer)
      ? [{ questionId: question.id, optionIds: answer.optionIds, ...(answer.otherText ? { otherText: answer.otherText } : {}) }]
      : [];
  });
}

/**
 * Buttons keep one opaque id per action for the life of the card. The ids are
 * derived from a stored random seed, so any server can redraw any step, and
 * each id also has its own `chat_actions` row, which alone gives it meaning.
 */
function wizardToken(seed: string, action: TelegramWizardAction): string {
  const key = JSON.stringify([
    action.type,
    "questionId" in action ? action.questionId : null,
    "optionId" in action ? action.optionId : null,
  ]);
  return `pcq:${createHmac("sha256", seed).update(key).digest().subarray(0, 16).toString("base64url")}`;
}

function wizardActions(interaction: AskUserQuestionsInteraction): TelegramWizardAction[] {
  return [
    ...interaction.payload.questions.flatMap((question): TelegramWizardAction[] => [
      ...choicesOf(question).map((option) => ({ type: "option" as const, questionId: question.id, optionId: option.id })),
      ...(["next", "skip", "back", "write", "stop_writing", "clear_text", "page_prev", "page_next", "change"] as const)
        .map((type) => ({ type, questionId: question.id })),
    ]),
    ...(["summary_page_prev", "summary_page_next", "summary_back", "submit"] as const).map((type) => ({ type })),
  ];
}

function excerpt(text: string, limit: number): string {
  const points = Array.from(text.trim());
  return points.length <= limit ? points.join("") : `${points.slice(0, limit - 1).join("").trimEnd()}…`;
}

function answerLabels(question: AskUserQuestionsQuestion, answer: TelegramWizardAnswer | undefined): string {
  const labels = (answer?.optionIds ?? []).flatMap((id) => {
    const option = question.options.find((candidate) => candidate.id === id);
    return option ? [option.label] : [];
  });
  if (answer?.otherText) labels.push(answer.otherText);
  return labels.join("; ");
}

type WizardView = {
  interaction: AskUserQuestionsInteraction;
  seed: string;
  taskUrl: string | null;
  state: TelegramCardState;
};

function questionCard(view: WizardView, draft: TelegramWizardDraft, question: AskUserQuestionsQuestion) {
  const { interaction, seed, state } = view;
  const { questions, questionSet } = interaction.payload;
  const source = canonicalQuestion(interaction, question);
  const choices = choicesOf(question);
  const current = draft.answers[question.id];
  const required = wizardQuestionRequired(interaction, question);
  const multiple = question.selectionMode === "multi" && choices.length > 0;
  const writing = wizardTextQuestion(interaction, state) !== null;
  const token = (action: TelegramWizardAction) => wizardToken(seed, action);
  const button = (
    type: "next" | "skip" | "back" | "write" | "stop_writing" | "clear_text",
    label: string,
  ): SafeExternalChatCardAction => ({ type: "callback", actionId: token({ type, questionId: question.id }), label });

  const body: string[] = [];
  if (draft.step === 0) {
    for (const context of [interaction.summary, questionSet?.description]) if (context?.trim()) body.push(context.trim());
  }
  const position = questions.length > 1 ? `Question ${draft.step + 1} of ${questions.length}` : null;
  if (position || !required) body.push([position, required ? null : "(optional)"].filter(Boolean).join(" "));
  if (source?.header && source.header !== question.helpText && source.header !== question.prompt) body.push(source.header);
  body.push(question.prompt);
  if (question.helpText?.trim()) body.push(question.helpText.trim());

  const actions: SafeExternalChatCardAction[] = [];
  const showChoices = choices.length > 0 && !draft.writing;
  const paginated = choices.length > TELEGRAM_UNPAGINATED_MAX_OPTIONS;
  const pageSize = paginated ? TELEGRAM_INLINE_PAGE_SIZE : choices.length;
  const pageChoices = choices.slice(state.page * pageSize, (state.page + 1) * pageSize);
  const recommended = (option: AskUserQuestionsQuestionOption) =>
    source?.options?.find((item) => item.id === option.id)?.recommended ? " (recommended)" : "";
  // Buttons are short. When a label would be cut or an option has a
  // description, the message lists the options and both sides carry a number.
  const listed = pageChoices.some((option) => option.description?.trim() || option.label.length > LISTED_LABEL_LENGTH);
  if (showChoices) {
    if (multiple) body.push("Choose one or more, then tap Next.");
    if (listed) {
      body.push(...pageChoices.map((option) =>
        `(${choices.indexOf(option) + 1}) ${option.label}${recommended(option)}${option.description?.trim() ? `: ${option.description.trim()}` : ""}`));
    }
  }
  if (writing) body.push(telegramTextQuestionInstructions(interaction, question));
  if (current?.otherText) {
    const shown = excerpt(current.otherText, EXCERPT_LENGTH);
    body.push(`Your own answer: ${shown}${shown === current.otherText.trim() ? "" : " (shortened here, saved in full)"}`);
  }

  if (draft.writing && choices.length > 0) {
    actions.push(button("stop_writing", "Back to the choices"));
  } else {
    if (choices.length > 0 && wizardQuestionAllowsText(interaction, question)) {
      actions.push(button("write", source?.customAnswer?.label?.trim() || "Write my own answer"));
    }
    if (multiple && current?.otherText) actions.push(button("clear_text", "Remove my own answer"));
    if (!multiple && hasAnswer(current)) actions.push(button("next", "Keep this answer"));
    if (!required) actions.push(button("skip", "Skip"));
    if (draft.editing) actions.push(button("back", "Back to summary"));
    else if (draft.step > 0) actions.push(button("back", "Back"));
  }

  const selection = showChoices ? {
    actionId: token({ type: "next", questionId: question.id }),
    label: multiple ? "Choose one or more" : "Choose an answer",
    ...(multiple ? { multiple: true, submitLabel: "Next" } : {}),
    ...(paginated ? {
      prevActionId: token({ type: "page_prev", questionId: question.id }),
      nextActionId: token({ type: "page_next", questionId: question.id }),
    } : {}),
    options: choices.map((option, index) => {
      const selected = current?.optionIds.includes(option.id) ?? false;
      return {
        actionId: token({ type: "option", questionId: question.id, optionId: option.id }),
        label: `${!multiple && selected ? "✓ " : ""}${listed ? `${index + 1}. ` : ""}${option.label}${recommended(option)}`,
        ...(multiple && selected ? { selected: true } : {}),
      };
    }),
  } : undefined;
  return { body, actions, selection };
}

function summaryCard(view: WizardView, draft: TelegramWizardDraft) {
  const { interaction, seed } = view;
  const { questions, submitLabel } = interaction.payload;
  const budget = Math.floor(SUMMARY_BUDGET / questions.length);
  let shortened = false;
  const show = (text: string, limit: number) => {
    const shown = excerpt(text, limit);
    if (shown !== text.trim()) shortened = true;
    return shown;
  };
  const answers = questions.map((question, index) => {
    const text = answerLabels(question, draft.answers[question.id]);
    return `${questions.length > 1 ? `Question ${index + 1}: ` : ""}${show(question.prompt, Math.floor(budget * 0.4))}\nYour answer: ${text ? show(text, Math.floor(budget * 0.5)) : "skipped"}`;
  });
  const paginated = questions.length > TELEGRAM_UNPAGINATED_MAX_OPTIONS;
  return {
    body: [
      "Check your answers. Nothing is sent until you submit.",
      ...answers,
      ...(shortened ? ["Long text is shortened here. Your answers are sent in full."] : []),
    ],
    actions: [
      { type: "callback" as const, actionId: wizardToken(seed, { type: "submit" }), label: submitLabel?.trim() || "Submit", style: "primary" as const },
      { type: "callback" as const, actionId: wizardToken(seed, { type: "summary_back" }), label: "Back" },
    ] as SafeExternalChatCardAction[],
    selection: {
      actionId: wizardToken(seed, { type: "summary_back" }),
      label: "Change an answer",
      ...(paginated ? {
        prevActionId: wizardToken(seed, { type: "summary_page_prev" }),
        nextActionId: wizardToken(seed, { type: "summary_page_next" }),
      } : {}),
      options: questions.map((question, index) => ({
        actionId: wizardToken(seed, { type: "change", questionId: question.id }),
        label: questions.length > 1 ? `Change ${index + 1}: ${excerpt(question.prompt, 40)}` : "Change my answer",
      })),
    },
  };
}

/** The sanitized card for the step on screen. */
export function telegramWizardPayload(view: WizardView): SafeChatPublicationPayload {
  const { interaction, taskUrl, state } = view;
  const draft = state.wizard ?? newDraft(null, 0);
  const question = interaction.payload.questions[draft.step];
  const card = question ? questionCard(view, draft, question) : summaryCard(view, draft);
  const title = interaction.payload.title ?? interaction.title ?? "Input needed";
  // Card titles are cut at 160 characters, so a longer one is also shown whole.
  const body = [...(draft.step === 0 && title.length > 160 ? [title] : []), ...card.body].join("\n\n");
  return projectSafeChatPublication({
    classification: "external",
    source: "issue_interaction",
    text: [title, body, taskUrl ? `Open the task in Paperclip to respond: ${taskUrl}` : "Open the task in Paperclip to respond."].join("\n\n"),
    progressState: "waiting_for_input",
    interaction: {
      id: interaction.id,
      card: {
        kind: "question",
        title,
        body,
        actions: [...card.actions, ...(taskUrl ? [{ type: "link" as const, label: "Open in Paperclip", url: taskUrl }] : [])],
        ...(card.selection ? { selection: card.selection } : {}),
      },
    },
  });
}

/** Every step, choice page and writing view must be readable without a cut. */
function everyStepFits(view: Omit<WizardView, "state">): boolean {
  return view.interaction.payload.questions.every((question, step) => {
    const pages = Math.max(1, Math.ceil(choicesOf(question).length / TELEGRAM_INLINE_PAGE_SIZE));
    const views = [
      ...Array.from({ length: pages }, (_, page) => ({ page, writing: false })),
      ...(wizardQuestionAllowsText(view.interaction, question) ? [{ page: 0, writing: true }] : []),
    ];
    return views.every(({ page, writing }) => {
      const { card } = telegramWizardPayload({
        ...view,
        state: { page, wizard: { ...newDraft(null, 0), step, writing } },
      });
      return telegramCardTextFits(card?.title ?? "", card?.body ?? "", CURRENT_ANSWER_RESERVE);
    });
  });
}

export interface TelegramQuestionWizardPlan {
  payload: SafeChatPublicationPayload;
  buildActionRows: (input: {
    companyId: string;
    endpointId: string;
    conversationId: string;
    publicationId: string;
    interactionId: string;
    expiresAt: string;
  }) => Array<typeof chatActions.$inferInsert>;
}

/** Null when the card cannot be shown completely in Telegram; it then stays a link. */
export function planTelegramQuestionWizard(
  interaction: IssueThreadInteraction,
  taskUrl: string | null,
): TelegramQuestionWizardPlan | null {
  if (interaction.kind !== "ask_user_questions") return null;
  // The welcome card's questions are replaced when it is answered.
  if (interaction.idempotencyKey?.startsWith(ONBOARDING_WELCOME_CHOICE_KEY_PREFIX)) return null;
  const { questions } = interaction.payload;
  const optionCounts = questions.map((question) => choicesOf(question).length);
  if (
    questions.length === 0 ||
    questions.length > MAX_QUESTIONS ||
    optionCounts.some((count) => count > MAX_OPTIONS_PER_QUESTION) ||
    optionCounts.reduce((total, count) => total + count, 0) > MAX_TOTAL_OPTIONS ||
    questions.some((question, index) => optionCounts[index] === 0 && !wizardQuestionAllowsText(interaction, question))
  ) return null;
  const view = { interaction, taskUrl, seed: randomBytes(24).toString("base64url") };
  if (!everyStepFits(view)) return null;
  return {
    payload: telegramWizardPayload({ ...view, state: initialWizardState() }),
    buildActionRows: ({ companyId, endpointId, conversationId, publicationId, interactionId, expiresAt }) => {
      const base = { companyId, endpointId, conversationId, status: "issued" as const };
      const binding = { version: 1, publicationId, interactionId, seed: view.seed, expiresAt };
      return [
        ...wizardActions(interaction).map((action) => ({
          ...base,
          kind: "telegram_card_control",
          providerActionId: wizardToken(view.seed, action),
          payload: { ...binding, control: "wizard", action },
        })),
        {
          ...base,
          kind: "telegram_reply_question",
          providerActionId: `telegram_reply:${publicationId}`,
          payload: { ...binding, mode: "wizard" },
        },
      ];
    },
  };
}

export function isTelegramWizardControl(binding: { kind: string; payload: Record<string, unknown> }): boolean {
  return binding.kind === "telegram_card_control" && binding.payload.control === "wizard";
}
