import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  authUsers,
  chatActions,
  chatConversations,
  chatExternalPrincipals,
  chatIdentityLinks,
  chatPublications,
  chatSdkState,
  companyMemberships,
  issues,
  issueThreadInteractions,
} from "@paperclipai/db";
import type { AskUserQuestionsPayload, RequestConfirmationPayload } from "@paperclipai/shared";
import { cardStateStorageKey } from "../../services/chat-channels/telegram/card-state.js";
import { callbackDedupeKey } from "../../services/chat-channels/telegram/callback-dedupe.js";
import {
  TELEGRAM_CALLBACK_DATA_LIMIT_BYTES,
  telegramCallbackDataByteLength,
  telegramChatSdkCallbackData,
} from "../../services/chat-interaction-publications.js";
import { issueThreadInteractionService } from "../../services/issue-thread-interactions.js";
import { createChatChannelHarness } from "./harness.js";
import { describeEmbeddedPostgres, makeMessage, type TestDb } from "./providers.js";
import { createTelegramChaosHarness, type TelegramChaosDm } from "./telegram-chaos-harness.js";

type Drawn = {
  title: string;
  text: string;
  buttons: Array<{ id?: string; url?: string; label: string }>;
};

const threeQuestions: AskUserQuestionsPayload = {
  version: 1,
  title: "Release plan",
  questions: [
    {
      id: "env",
      prompt: "Which environment?",
      helpText: "Staging is a copy of production.",
      selectionMode: "single",
      allowOther: false,
      options: [
        { id: "staging", label: "Staging", description: "No customers" },
        { id: "prod", label: "Production", description: "Live customers" },
      ],
    },
    {
      id: "checks",
      prompt: "Which checks must pass?",
      selectionMode: "multi",
      allowOther: false,
      options: [
        { id: "unit", label: "Unit tests" },
        { id: "e2e", label: "Browser tests" },
      ],
    },
    {
      id: "window",
      prompt: "When should it go out?",
      selectionMode: "single",
      allowOther: true,
      options: [{ id: "now", label: "Now" }],
    },
  ],
};

describeEmbeddedPostgres("chat channels: Telegram question wizard", () => {
  const h = createChatChannelHarness();
  const { seedActiveTelegramDm } = createTelegramChaosHarness(h);
  let db!: TestDb;
  const previousPublicUrl = process.env.PAPERCLIP_PUBLIC_URL;
  beforeAll(() => {
    db = h.db;
    process.env.PAPERCLIP_PUBLIC_URL = "https://paperclip.example";
  });
  afterAll(() => {
    if (previousPublicUrl === undefined) delete process.env.PAPERCLIP_PUBLIC_URL;
    else process.env.PAPERCLIP_PUBLIC_URL = previousPublicUrl;
  });

  type NewCard = Parameters<ReturnType<typeof issueThreadInteractionService>["create"]>[1];

  /** Sends a card and returns the ways a person can act on it. */
  async function sendCard(ctx: TelegramChaosDm, input: NewCard, options: { ownerCard?: boolean } = {}) {
    let issueId = ctx.conversation.issueId;
    if (options.ownerCard !== false) {
      // A task without its own chat: the card is pushed to the owner's DM.
      issueId = randomUUID();
      await db.insert(issues).values({
        id: issueId, companyId: ctx.fixture.companyId, title: "Ordinary task", status: "in_progress",
        priority: "medium", assigneeAgentId: ctx.fixture.assignedAgentId,
      });
    }
    const service = issueThreadInteractionService(db);
    const issue = { id: issueId, companyId: ctx.fixture.companyId };
    const interaction = await service.create(issue, input, { agentId: ctx.fixture.assignedAgentId });
    await ctx.service.processPendingPublications();
    const [publication] = await db.select().from(chatPublications).where(eq(
      chatPublications.idempotencyKey, `interaction:${interaction.id}:${ctx.endpoint.id}`,
    ));
    expect(publication?.state).toBe("published");
    const messageId = publication!.providerMessageId!;

    const draw = (raw: string): Drawn => {
      const { card } = JSON.parse(raw) as { card: { title: string; children: Array<Record<string, any>> } };
      const buttons = card.children.filter((child) => child.type === "actions").flatMap((child) => child.children);
      return {
        title: card.title,
        text: card.children.filter((child) => child.type === "text").map((child) => child.content).join("\n\n"),
        buttons,
      };
    };
    const screen = (): Drawn => {
      const edit = ctx.providerRuntime.edits.filter((item) => item.messageId === messageId).at(-1);
      const post = ctx.providerRuntime.posts.find((item) => item.text.includes(interaction.payload && "questions" in interaction.payload
        ? (interaction.payload.title ?? interaction.payload.questions[0]!.prompt)
        : (interaction.payload as RequestConfirmationPayload).prompt) && item.text.startsWith("{"));
      return draw((edit ?? post)!.text);
    };
    const labels = () => screen().buttons.map((button) => button.label);
    const buttonId = (label: string) => {
      const found = screen().buttons.find((button) => button.label.replace(/^[☐☑✓] /, "") === label);
      if (!found?.id) throw new Error(`No button "${label}" in: ${labels().join(" | ")}`);
      return found.id;
    };
    const tapId = async (actionId: string, tap: { callbackId?: string; userId?: string } = {}) => {
      await ctx.callbacks.onAction!({
        endpointId: ctx.endpoint.id,
        provider: "telegram",
        event: {
          actionId, messageId, threadId: ctx.thread.thread.id, thread: ctx.thread.thread, value: undefined,
          raw: { id: tap.callbackId ?? `cb-${randomUUID()}`, data: telegramChatSdkCallbackData(actionId) },
          user: {
            userId: tap.userId ?? ctx.chatId, userName: "person", fullName: "Person",
            isBot: false, isMe: false, isSystem: false,
          },
        } as never,
      });
      await ctx.service.processPendingPublications();
    };
    const tap = (label: string, input?: Parameters<typeof tapId>[1]) => tapId(buttonId(label), input);
    let nextMessage = 5_000;
    const reply = async (text: string, input: { to?: string; id?: number; userId?: string; date?: number; attachments?: unknown[] } = {}) => {
      const id = input.id ?? (nextMessage += 1);
      const userId = input.userId ?? ctx.chatId;
      await h.deliverMessage({
        callbacks: ctx.callbacks, endpointId: ctx.endpoint.id, provider: "telegram", thread: ctx.thread.thread,
        message: makeMessage({
          id: `${ctx.chatId}:${id}`, text, userId,
          ...(input.attachments ? { attachments: input.attachments as never } : {}),
          raw: {
            message_id: id, chat: { id: Number(ctx.chatId), type: "private" },
            ...(input.date ? { date: input.date } : {}),
            reply_to_message: { message_id: Number((input.to ?? messageId).split(":").at(-1)), from: { id: 1, is_bot: true } },
          },
        }),
        trigger: "direct_message",
      });
      await ctx.service.processPendingProviderEffects();
      await ctx.service.processPendingPublications();
      return id;
    };
    const stored = async () => (await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.id, interaction.id)))[0]!;
    const notices = () => ctx.providerRuntime.posts.filter((post) => !post.text.startsWith("{")).map((post) => post.text);
    const taskCount = async () => (await db.select({ id: issues.id }).from(issues).where(eq(issues.companyId, ctx.fixture.companyId))).length;
    return { interaction, issue, publication: publication!, messageId, screen, labels, buttonId, tap, tapId, reply, stored, notices, taskCount };
  }

  const ask = (payload: AskUserQuestionsPayload): NewCard => ({ kind: "ask_user_questions", payload } as NewCard);
  const confirm = (payload: Partial<RequestConfirmationPayload> = {}): NewCard => ({
    kind: "request_confirmation", continuationPolicy: "wake_assignee",
    payload: { version: 1, prompt: "Delete the old export?", rejectRequiresReason: true, ...payload },
  } as NewCard);

  async function linkSecondPerson(ctx: TelegramChaosDm, externalId: string, linked = true) {
    const userId = `second-${randomUUID()}`;
    const [first] = await db.select().from(chatExternalPrincipals).where(and(
      eq(chatExternalPrincipals.companyId, ctx.fixture.companyId), eq(chatExternalPrincipals.externalId, ctx.chatId),
    ));
    const [principal] = await db.insert(chatExternalPrincipals).values({
      companyId: ctx.fixture.companyId, provider: "telegram", providerAccountId: first!.providerAccountId, externalId, kind: "user",
    }).returning();
    if (!linked) return;
    await db.insert(authUsers).values({
      id: userId, name: "Second", email: `${userId}@example.com`, emailVerified: true, createdAt: new Date(), updatedAt: new Date(),
    });
    await db.insert(companyMemberships).values({
      companyId: ctx.fixture.companyId, principalType: "user", principalId: userId, status: "active", membershipRole: "operator",
    });
    await db.insert(chatIdentityLinks).values({
      companyId: ctx.fixture.companyId, endpointId: ctx.endpoint.id, principalId: principal!.id,
      paperclipUserId: userId, status: "linked", confirmedAt: new Date(),
    });
  }

  it("steps an owner through three questions and submits every answer once", async () => {
    const ctx = await seedActiveTelegramDm();
    const card = await sendCard(ctx, ask(threeQuestions));
    const [conversation] = await db.select().from(chatConversations).where(eq(chatConversations.id, card.publication.conversationId));
    expect(conversation!.sessionGeneration).toBeLessThanOrEqual(0);

    expect(card.screen().title).toBe("Release plan");
    expect(card.screen().text).toContain("Question 1 of 3");
    expect(card.screen().text).toContain("Staging is a copy of production.");
    expect(card.screen().text).toContain("(2) Production: Live customers");
    expect(card.labels()).toEqual(["1. Staging", "2. Production", "Open in Paperclip"]);
    const tokens = await db.select().from(chatActions).where(eq(sql`${chatActions.payload}->>'interactionId'`, card.interaction.id));
    for (const token of tokens.filter((row) => row.kind === "telegram_card_control")) {
      expect(telegramCallbackDataByteLength(token.providerActionId)).toBeLessThanOrEqual(TELEGRAM_CALLBACK_DATA_LIMIT_BYTES);
    }

    await card.tap("1. Staging");
    expect(card.screen().text).toContain("Question 2 of 3");
    expect(card.labels()).toEqual(["☐ Unit tests", "☐ Browser tests", "Next", "Back", "Open in Paperclip"]);
    await card.tap("Next");
    expect(card.notices()).toContain("This question needs an answer before you continue.");
    await card.tap("Unit tests");
    await card.tap("Browser tests");
    await card.tap("Unit tests");
    await card.tap("Unit tests");
    expect(card.labels().slice(0, 2)).toEqual(["☑ Unit tests", "☑ Browser tests"]);
    await card.tap("Next");

    await card.tap("Write my own answer");
    expect(card.screen().text).toContain("Reply directly to this message in Telegram to answer.");
    expect(card.labels()).toEqual(["Back to the choices", "Open in Paperclip"]);
    await card.reply("Sunday at 22:00");

    expect(card.screen().text).toContain("Check your answers");
    expect(card.screen().text).toContain("Your answer: Browser tests; Unit tests");
    expect(card.screen().text).toContain("Your answer: Sunday at 22:00");
    expect(card.labels()).toContain("Open in Paperclip");
    expect((await card.stored()).status).toBe("pending");
    expect((await card.stored()).result).toBeNull();

    await card.tap("Submit");
    expect(await card.stored()).toMatchObject({
      status: "answered",
      result: { answers: [
        { questionId: "env", optionIds: ["staging"] },
        { questionId: "checks", optionIds: ["e2e", "unit"] },
        { questionId: "window", optionIds: [], otherText: "Sunday at 22:00" },
      ] },
    });
    expect(card.screen().text).toContain("Answered: Staging");
    expect(card.screen().text).toContain("Answered: Sunday at 22:00");
    expect(card.labels()).toEqual([]);
    const issued = await db.select().from(chatActions).where(and(
      eq(sql`${chatActions.payload}->>'interactionId'`, card.interaction.id), eq(chatActions.status, "issued"),
    ));
    expect(issued.filter((row) => row.kind.startsWith("telegram_"))).toEqual([]);
    expect(await db.select().from(activityLog).where(and(
      eq(activityLog.entityId, card.issue.id), eq(activityLog.action, "issue.thread_interaction_answered"),
    ))).toHaveLength(1);

    // A late reply to the settled card must not open an unrelated task.
    const tasks = await card.taskCount();
    await card.reply("One more thing");
    expect(card.notices().at(-1)).toContain("already answered or closed");
    expect(await card.taskCount()).toBe(tasks);
  });

  it("goes back, changes one answer from the summary, and skips an optional question", async () => {
    const ctx = await seedActiveTelegramDm();
    const [env, checks, window] = threeQuestions.questions;
    const card = await sendCard(ctx, ask({
      version: 1, title: "Optional plan",
      questions: [env!, { ...checks!, required: false }, { ...window!, required: false }],
    }));
    await card.tap("1. Staging");
    await card.tap("Back");
    expect(card.screen().text).toContain("Question 1 of 3");
    expect(card.labels()).toContain("✓ 1. Staging");
    await card.tap("Keep this answer");
    expect(card.screen().text).toContain("Question 2 of 3 (optional)");
    await card.tap("Unit tests");
    await card.tap("Skip");
    await card.tap("Skip");
    expect(card.screen().text.match(/Your answer: skipped/g)).toHaveLength(2);

    await card.tap("Change 1: Which environment?");
    expect(card.labels()).toContain("Back to summary");
    await card.tap("2. Production");
    expect(card.screen().text).toContain("Your answer: Production");
    await card.tap("Back");
    expect(card.screen().text).toContain("Question 3 of 3");
    await card.tap("Now");
    await card.tap("Submit");
    expect((await card.stored()).result).toMatchObject({ answers: [
      { questionId: "env", optionIds: ["prod"] },
      { questionId: "window", optionIds: ["now"] },
    ] });
  });

  it("ignores a second tap, a repeated callback and a repeated reply", async () => {
    const ctx = await seedActiveTelegramDm();
    const text = (id: string, prompt: string) => ({
      id, prompt, selectionMode: "single" as const, options: [{ id: `${id}-text`, label: "Text", freeText: true }],
    });
    const card = await sendCard(ctx, ask({
      version: 1, title: "Repeats", questions: [threeQuestions.questions[0]!, text("a", "First text?"), text("b", "Second text?")],
    }));
    const staging = card.buttonId("1. Staging");
    const production = card.buttonId("2. Production");
    await Promise.all([card.tapId(staging, { callbackId: "same" }), card.tapId(staging, { callbackId: "same" })]);
    // The first step's other button, tapped late, must not change anything.
    await card.tapId(production);
    expect(card.screen().text).toContain("Question 2 of 3");

    const id = await card.reply("Alpha");
    expect(card.screen().text).toContain("Question 3 of 3");
    await card.reply("Alpha", { id });
    expect(card.screen().text).toContain("Question 3 of 3");
    // Written before the third question was on screen.
    await card.reply("Alpha again", { date: Math.floor(Date.now() / 1_000) - 60 });
    expect(card.notices().at(-1)).toContain("already moved to another question");
    await card.reply("Beta");

    const submit = card.buttonId("Submit");
    await Promise.allSettled([card.tapId(submit), card.tapId(submit)]);
    await card.tapId(submit);
    expect((await card.stored()).result).toMatchObject({ answers: [
      { questionId: "env", optionIds: ["staging"] },
      { questionId: "a", otherText: "Alpha" },
      { questionId: "b", otherText: "Beta" },
    ] });
    expect(await db.select().from(activityLog).where(and(
      eq(activityLog.entityId, card.issue.id), eq(activityLog.action, "issue.thread_interaction_answered"),
    ))).toHaveLength(1);
  });

  it("recovers a reply whose webhook is repeated after a crash before its receipt was stored", async () => {
    const ctx = await seedActiveTelegramDm();
    const card = await sendCard(ctx, ask(threeQuestions));
    await card.tap("2. Production");
    await card.tap("Unit tests");
    await card.tap("Next");
    await card.tap("Write my own answer");
    const tasks = await card.taskCount();
    const id = await card.reply("Tomorrow");
    await db.delete(chatActions).where(eq(chatActions.providerActionId, `telegram_reply_processed:${ctx.chatId}:${id}`));
    await card.reply("Tomorrow", { id });
    expect(card.screen().text).toContain("Your answer: Tomorrow");
    expect(card.notices()).toEqual(expect.not.arrayContaining([expect.stringContaining("Use the buttons")]));
    expect(await card.taskCount()).toBe(tasks);
  });

  it("keeps the draft with the person who started it", async () => {
    const ctx = await seedActiveTelegramDm();
    await linkSecondPerson(ctx, "77001");
    await linkSecondPerson(ctx, "77002", false);
    const card = await sendCard(ctx, ask(threeQuestions), { ownerCard: false });
    await card.tap("1. Staging");
    const edits = ctx.providerRuntime.edits.length;
    await card.tap("Unit tests", { userId: "77001" });
    expect(card.notices().at(-1)).toContain("Someone else is already answering");
    await card.tap("Unit tests", { userId: "77002" });
    expect(ctx.providerRuntime.edits).toHaveLength(edits);
    expect(card.labels()).toContain("☐ Unit tests");

    await card.tap("Unit tests");
    await card.tap("Next");
    await card.tap("Write my own answer");
    await card.reply("Not mine to give", { userId: "77001" });
    expect(card.notices().at(-1)).toContain("Someone else is already answering");
    await card.reply("Not linked", { userId: "77002" });
    expect(card.notices().at(-1)).toContain("Link your Telegram account");
    await card.reply("Friday");
    await card.tap("Submit", { userId: "77001" });
    await card.tap("Submit", { userId: "77002" });
    expect((await card.stored()).status).toBe("pending");
    await card.tap("Submit");
    expect(await card.stored()).toMatchObject({ status: "answered", result: { answers: [{}, {}, { otherText: "Friday" }] } });
  });

  it("starts again when the Telegram account now belongs to another Paperclip user", async () => {
    const ctx = await seedActiveTelegramDm();
    await linkSecondPerson(ctx, "77003");
    const card = await sendCard(ctx, ask({ ...threeQuestions, questions: threeQuestions.questions.slice(0, 1).concat(threeQuestions.questions[2]!) }), { ownerCard: false });
    await card.tap("1. Staging");
    await card.tap("Now");
    const submit = card.buttonId("Submit");
    const [second] = await db.select({ userId: chatIdentityLinks.paperclipUserId }).from(chatIdentityLinks)
      .innerJoin(chatExternalPrincipals, eq(chatExternalPrincipals.id, chatIdentityLinks.principalId))
      .where(and(eq(chatIdentityLinks.endpointId, ctx.endpoint.id), eq(chatExternalPrincipals.externalId, "77003")));
    const [first] = await db.select().from(chatExternalPrincipals).where(and(
      eq(chatExternalPrincipals.companyId, ctx.fixture.companyId), eq(chatExternalPrincipals.externalId, ctx.chatId),
    ));
    await db.update(chatIdentityLinks).set({ paperclipUserId: second!.userId }).where(eq(chatIdentityLinks.principalId, first!.id));
    await card.tapId(submit);
    expect((await card.stored()).status).toBe("pending");
    expect(card.screen().text).toContain("Question 1 of 2");
  });

  it("stops at the token expiry and keeps nothing as an answer", async () => {
    const ctx = await seedActiveTelegramDm();
    const card = await sendCard(ctx, ask(threeQuestions));
    await card.tap("1. Staging");
    await db.update(chatActions)
      .set({ payload: sql`jsonb_set(${chatActions.payload}, '{expiresAt}', '"2020-01-01T00:00:00.000Z"')` })
      .where(eq(sql`${chatActions.payload}->>'interactionId'`, card.interaction.id));
    const edits = ctx.providerRuntime.edits.length;
    await card.tap("Unit tests");
    expect(ctx.providerRuntime.edits).toHaveLength(edits);
    const tasks = await card.taskCount();
    await card.reply("Too late");
    expect(card.notices().at(-1)).toContain("already answered or closed");
    expect(await card.taskCount()).toBe(tasks);
    expect((await card.stored()).status).toBe("pending");
  });

  it("shows the outcome when the card is settled elsewhere, even while a step is being drawn", async () => {
    const ctx = await seedActiveTelegramDm();
    const card = await sendCard(ctx, ask(threeQuestions));
    await card.tap("1. Staging");
    const toggle = card.buttonId("Unit tests");
    ctx.providerRuntime.editHook = async () => {
      ctx.providerRuntime.editHook = undefined;
      await issueThreadInteractionService(db).answerQuestions(card.issue, card.interaction.id, { answers: [
        { questionId: "env", optionIds: ["prod"] },
        { questionId: "checks", optionIds: ["e2e"] },
        { questionId: "window", optionIds: ["now"] },
      ] }, { userId: "owner-user" });
      await ctx.service.processPendingPublications();
    };
    await card.tapId(toggle);
    expect(card.screen().text).toContain("Answered: Production");
    expect(card.labels()).toEqual([]);
    await card.tapId(toggle);
    expect(card.labels()).toEqual([]);
    expect((await card.stored()).result).toMatchObject({ answers: [{ optionIds: ["prod"] }, { optionIds: ["e2e"] }, { optionIds: ["now"] }] });
  });

  it("undoes a step that Telegram did not draw, and submits only a summary that was drawn", async () => {
    const ctx = await seedActiveTelegramDm();
    const card = await sendCard(ctx, ask(threeQuestions));
    const staging = card.buttonId("1. Staging");
    ctx.providerRuntime.editError = new Error("Telegram editMessageText failed");
    await card.tapId(staging);
    ctx.providerRuntime.editError = null;
    expect(card.notices().at(-1)).toContain("Could not update the card");
    await card.tap("2. Production");
    await card.tap("Unit tests");
    await card.tap("Next");
    await card.tap("Write my own answer");
    ctx.providerRuntime.editError = new Error("Telegram editMessageText failed");
    await card.reply("Lost").catch(() => undefined);
    ctx.providerRuntime.editError = null;
    await ctx.service.processPendingProviderEffects();
    expect(card.notices().at(-1)).toContain("your reply was not saved");
    await card.reply("Kept");
    const submit = card.buttonId("Submit");

    // The saved draft no longer matches what the person last saw.
    const key = and(eq(chatSdkState.endpointId, ctx.endpoint.id), eq(chatSdkState.stateKey, cardStateStorageKey(card.publication.id)));
    const [row] = await db.select().from(chatSdkState).where(key);
    await db.update(chatSdkState).set({
      version: row!.version + 1,
      value: { ...(row!.value as object), selectedActionIds: ["wizard:unseen"] },
    }).where(key);
    await card.tapId(submit);
    expect((await card.stored()).status).toBe("pending");
    expect(card.screen().text).toContain("Your answer: Kept");
    await card.tap("Submit");
    expect(await card.stored()).toMatchObject({ status: "answered", result: { answers: [{ optionIds: ["prod"] }, {}, { otherText: "Kept" }] } });
  });

  it("applies a tap once when its webhook is repeated after the first lease ran out", async () => {
    const ctx = await seedActiveTelegramDm();
    const card = await sendCard(ctx, ask(threeQuestions));
    await card.tap("1. Staging");
    const toggle = card.buttonId("Unit tests");
    await card.tapId(toggle, { callbackId: "retry" });
    await db.update(chatSdkState).set({ expiresAt: new Date(Date.now() - 1_000) }).where(and(
      eq(chatSdkState.endpointId, ctx.endpoint.id), eq(chatSdkState.stateKey, callbackDedupeKey("retry")),
    ));
    await card.tapId(toggle, { callbackId: "retry" });
    expect(card.labels()).toContain("☑ Unit tests");
  });

  it("explains an invalid written answer and accepts the next one", async () => {
    const ctx = await seedActiveTelegramDm();
    const card = await sendCard(ctx, ask({
      version: 1,
      questionSet: { schema: "paperclip.question_set.v1", questions: [
        { id: "name", prompt: "Service name?", required: true, answerMode: "text" },
        { id: "port", prompt: "Which port?", required: true, answerMode: "text", textValidation: { inputType: "integer", minimum: 1, maximum: 65535 } },
      ] },
    } as never));
    await card.reply("api");
    expect(card.screen().text).toContain("Format: whole number, between 1 and 65535.");
    await card.reply("70000");
    expect(card.notices().at(-1)).toContain("Your answer must be at most 65535.");
    await card.reply("8443", { attachments: [{ type: "file", name: "a.txt" }] });
    expect(card.notices().at(-1)).toContain("Files cannot be part of an answer");
    await card.reply("9".repeat(4_096));
    expect(card.notices().at(-1)).toContain("too long for one Telegram message");
    expect(card.screen().text).toContain("Question 2 of 2");
    await card.reply("8443");
    await card.tap("Submit");
    expect((await card.stored()).result).toMatchObject({ answers: [{ otherText: "api" }, { otherText: "8443" }] });
  });

  it("answers one question that used to be a link: own answer without a question set, and several choices plus an own answer", async () => {
    const ctx = await seedActiveTelegramDm();
    const [, checks, window] = threeQuestions.questions;
    const single = await sendCard(ctx, ask({ version: 1, title: "One own answer", questions: [window!] }));
    expect(single.labels()).toEqual(["Now", "Write my own answer", "Open in Paperclip"]);
    await single.reply("ignored while buttons are shown");
    expect(single.notices().at(-1)).toContain("Use the buttons");
    await single.tap("Write my own answer");
    await single.tap("Back to the choices");
    await single.tap("Write my own answer");
    await single.reply("Next week");
    await single.tap("Submit");
    expect((await single.stored()).result).toMatchObject({ answers: [{ questionId: "window", otherText: "Next week" }] });

    const multi = await sendCard(ctx, ask({ version: 1, title: "Several and own", questions: [{ ...checks!, allowOther: true }] }));
    await multi.tap("Unit tests");
    await multi.tap("Write my own answer");
    await multi.reply("Load tests");
    expect(multi.screen().text).toContain("Your own answer: Load tests");
    await multi.tap("Next");
    await multi.tap("Submit");
    expect((await multi.stored()).result).toMatchObject({ answers: [{ optionIds: ["unit"], otherText: "Load tests" }] });
  });

  it("tells the owner how to answer a text-only question, and the reply answers it", async () => {
    const ctx = await seedActiveTelegramDm();
    const card = await sendCard(ctx, ask({
      version: 1, title: "Name it",
      questions: [{ id: "n", prompt: "What is the name?", selectionMode: "single", options: [{ id: "t", label: "Type it", freeText: true }] }],
    }));
    const post = ctx.providerRuntime.posts.find((item) => item.text.includes("What is the name?"))!;
    expect(post.text).toContain("Reply directly to this message in Telegram to answer.");
    expect(post.text).toContain("Open in Paperclip");
    expect(post.text).not.toContain("Answer in Paperclip:");
    await card.reply("Falcon");
    expect((await card.stored()).result).toMatchObject({ answers: [{ questionId: "n", otherText: "Falcon" }] });
  });

  it("pages a long list inside the wizard", async () => {
    const ctx = await seedActiveTelegramDm();
    const card = await sendCard(ctx, ask({ version: 1, title: "Long list", questions: [
      { id: "region", prompt: "Region?", selectionMode: "single", allowOther: false, options: Array.from({ length: 14 }, (_, index) => ({ id: `r${index}`, label: `Region ${index}` })) },
      threeQuestions.questions[0]!,
    ] }));
    expect(card.labels()).toContain("Next (2/3) →");
    await card.tap("Next (2/3) →");
    await card.tap("Next (3/3) →");
    await card.tap("Region 13");
    await card.tap("2. Production");
    await card.tap("Submit");
    expect((await card.stored()).result).toMatchObject({ answers: [{ optionIds: ["r13"] }, { optionIds: ["prod"] }] });
  });

  it("rejects with a reason, and accepts with one tap", async () => {
    const ctx = await seedActiveTelegramDm();
    await linkSecondPerson(ctx, "77004");
    const card = await sendCard(ctx, confirm({ rejectLabel: "Request changes" }));
    expect(card.labels()).toEqual(["Accept", "Request changes", "Open in Paperclip"]);
    const lastPrompt = () => ctx.thread.post.mock.results.length;
    const before = lastPrompt();
    await card.tap("Request changes");
    expect((await card.stored()).status).toBe("pending");
    expect(card.notices().at(-1)).toContain('your reason for "Request changes"');
    const prompt = (await ctx.thread.post.mock.results[before]!.value as { id: string }).id;
    await card.reply("Mine", { to: prompt, userId: "77004" });
    expect(card.notices().at(-1)).toContain("Only the person who tapped");
    await card.reply("   ", { to: prompt });
    expect(card.notices().at(-1)).toContain("A reason is required.");
    expect((await card.stored()).status).toBe("pending");

    ctx.wakeup.mockClear();
    const id = await card.reply("Customers still use it", { to: prompt });
    await card.reply("Customers still use it", { to: prompt, id });
    expect(await card.stored()).toMatchObject({ status: "rejected", result: { reason: "Customers still use it" } });
    expect(card.labels()).toEqual([]);
    expect(await db.select().from(activityLog).where(and(
      eq(activityLog.entityId, card.issue.id), eq(activityLog.action, "issue.thread_interaction_rejected"),
    ))).toHaveLength(1);
    const tasks = await card.taskCount();
    await card.reply("And another thing", { to: prompt });
    expect(card.notices().at(-1)).toContain("already settled");
    expect(await card.taskCount()).toBe(tasks);

    const accepted = await sendCard(ctx, confirm({ prompt: "Archive the logs?" }));
    await accepted.tap("Accept");
    expect((await accepted.stored()).status).toBe("accepted");
  });

  it("does not use a reason that arrives after the card was accepted", async () => {
    const ctx = await seedActiveTelegramDm();
    const card = await sendCard(ctx, confirm());
    const before = ctx.thread.post.mock.results.length;
    await card.tap("Reject");
    const prompt = (await ctx.thread.post.mock.results[before]!.value as { id: string }).id;
    await card.tap("Accept");
    await card.reply("Too late", { to: prompt });
    expect(card.notices().at(-1)).toContain("already settled");
    expect((await card.stored()).status).toBe("accepted");
  });

  it.each([
    ["cancelled", "Cancelled in Paperclip"],
    ["replaced", "Expired: replaced by a newer request"],
  ] as const)("shows that a card was %s midway and stops its buttons and replies", async (how, outcome) => {
    const ctx = await seedActiveTelegramDm();
    const card = await sendCard(ctx, ask(threeQuestions));
    await card.tap("2. Production");
    await card.tap("Unit tests");
    await card.tap("Next");
    await card.tap("Write my own answer");
    await card.tap("Back to the choices");
    const now = card.buttonId("Now");
    const write = card.buttonId("Write my own answer");
    const service = issueThreadInteractionService(db);
    if (how === "cancelled") await service.cancelQuestions(card.issue, card.interaction.id, {}, { userId: "owner-user" });
    else await service.create(card.issue, ask(threeQuestions), { agentId: ctx.fixture.assignedAgentId });
    await ctx.service.processPendingPublications();
    const settled = await card.stored();
    expect(settled.status).toBe(how === "cancelled" ? "cancelled" : "expired");
    expect(card.screen().text).toContain(outcome);
    expect(card.labels()).toEqual([]);

    const edits = ctx.providerRuntime.edits.length;
    await card.tapId(now);
    await card.tapId(write);
    const tasks = await card.taskCount();
    await card.reply("Sunday");
    expect(card.notices().at(-1)).toContain("already answered or closed");
    expect(await card.taskCount()).toBe(tasks);
    expect(ctx.providerRuntime.edits).toHaveLength(edits);
    expect(await card.stored()).toMatchObject({ status: settled.status, result: settled.result });
  });

  it("gives no decision buttons for a confirmation that is too long to show whole", async () => {
    const ctx = await seedActiveTelegramDm();
    const detailsMarkdown = "All of this matters. ".repeat(250);
    for (const payload of [{ detailsMarkdown }, { detailsMarkdown, rejectRequiresReason: false }]) {
      const card = await sendCard(ctx, confirm(payload));
      expect(card.screen().text).toContain("This text is shortened here. Read all of it in Paperclip before you decide.");
      expect(card.labels()).toEqual(["Open in Paperclip"]);
    }
  });

  it.each(["project Git access", "a text too long to read"] as const)(
    "refuses a button that an older release sent for %s",
    async (kind) => {
      const ctx = await seedActiveTelegramDm();
      const card = await sendCard(ctx, confirm({ prompt: `Decide on ${kind}?`, rejectRequiresReason: false }));
      const buttons = [card.buttonId("Accept"), card.buttonId("Reject")];
      // What the older release left behind: live buttons on a card that must be a link now.
      if (kind === "project Git access") {
        await db.update(issueThreadInteractions).set({
          payload: { ...(card.interaction.payload as RequestConfirmationPayload), projectGitAuthorization: { version: 1, projectId: randomUUID() } } as never,
        }).where(eq(issueThreadInteractions.id, card.interaction.id));
      } else {
        await db.update(chatPublications).set({
          payload: { ...card.publication.payload, card: { ...card.publication.payload.card!, body: "All of this matters. ".repeat(250) } },
        }).where(eq(chatPublications.id, card.publication.id));
      }
      for (const button of buttons) {
        await card.tapId(button);
        expect(card.notices().at(-1)).toContain("can only be decided in Paperclip");
        expect((await card.stored()).status).toBe("pending");
      }
    },
  );
});
