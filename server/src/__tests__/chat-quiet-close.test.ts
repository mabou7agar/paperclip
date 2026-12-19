import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agents,
  agentWakeupRequests,
  approvals,
  chatConversations,
  chatEndpoints,
  chatMessageLinks,
  chatPublications,
  companies,
  createDb,
  heartbeatRuns,
  issueApprovals,
  issueComments,
  issues,
  issueThreadInteractions,
  toolApplications,
  toolConnections,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import {
  QUIET_CHAT_CLOSE_ACTION,
  QUIET_CHAT_CLOSE_DEFAULT_MINUTES,
  chatQuietCloseService,
  closedChatTaskComment,
  findQuietChatCandidates,
  quietChatCloseMinutes,
  quietCloseComment,
  quietCloseSurfaceSupported,
} from "../services/chat-channels/quiet-close.js";
import { chatsViewService } from "../services/chat-channels/chats-view.js";
import { chatCustomerRequestOriginId } from "../services/chat-channels/session-memory.js";

describe("quiet chat settings and surfaces", () => {
  it("defaults to 30 minutes, honours a value, and treats 0 or null as off", () => {
    expect(quietChatCloseMinutes(undefined)).toBe(QUIET_CHAT_CLOSE_DEFAULT_MINUTES);
    expect(quietChatCloseMinutes({})).toBe(30);
    expect(quietChatCloseMinutes({ quietChatCloseMinutes: 45 })).toBe(45);
    expect(quietChatCloseMinutes({ quietChatCloseMinutes: 0 })).toBeNull();
    expect(quietChatCloseMinutes({ quietChatCloseMinutes: null })).toBeNull();
  });

  it("closes only surfaces where the next message rolls over", () => {
    expect(quietCloseSurfaceSupported("telegram", { externalThreadId: "telegram:77117711", isDirectMessage: true })).toBe(true);
    expect(quietCloseSurfaceSupported("telegram", { externalThreadId: "telegram:-1001234", isDirectMessage: false })).toBe(true);
    expect(quietCloseSurfaceSupported("whatsapp", { externalThreadId: "whatsapp:120363025246125486@g.us", isDirectMessage: false })).toBe(true);
    // Telegram topics and other native threads keep one task forever.
    expect(quietCloseSurfaceSupported("telegram", { externalThreadId: "telegram:-1001234:77", isDirectMessage: false })).toBe(false);
    expect(quietCloseSurfaceSupported("discord", { externalThreadId: "discord:guild:channel:thread", isDirectMessage: false })).toBe(false);
    // iMessage needs a delivered /new or /close; voice, email and GitHub are not chats.
    expect(quietCloseSurfaceSupported("imessage-photon", { externalThreadId: "photon:x", isDirectMessage: true })).toBe(false);
    expect(quietCloseSurfaceSupported("speko", { externalThreadId: "speko:x", isDirectMessage: true })).toBe(false);
    expect(quietCloseSurfaceSupported("github", { externalThreadId: "github:o/r:1", isDirectMessage: false })).toBe(false);
  });

  it("says what happened without addressing the chat", () => {
    expect(quietCloseComment(30)).toBe("Closed after 30 minutes without activity; a new message starts a new conversation.");
  });
});

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("quiet chat sweep", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-chat-quiet-close-");
    db = createDb(tempDb.connectionString);
  }, 30_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000);

  async function seedCompany(input: { provider?: "telegram" | "whatsapp" | "imessage-photon"; setup?: Record<string, unknown> } = {}) {
    const companyId = randomUUID();
    const agentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Quiet chats", issuePrefix: `Q${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Support", role: "general", status: "idle", adapterType: "claude_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} });
    const [application] = await db.insert(toolApplications).values({ companyId, name: "Chat", type: "mcp_http" }).returning();
    const [connection] = await db.insert(toolConnections).values({ companyId, applicationId: application!.id, name: "Telegram", uid: randomUUID(), transport: "mcp_remote", authKind: "none", enabled: true, status: "active" }).returning();
    const [endpoint] = await db.insert(chatEndpoints).values({
      companyId, connectionId: connection!.id, provider: input.provider ?? "telegram", publicId: randomUUID(), assignedAgentId: agentId, status: "active",
      ...(input.setup ? { setup: input.setup as never } : {}),
    }).returning();
    return { companyId, agentId, endpointId: endpoint!.id };
  }

  /** A chat task whose agent replied `quietMinutes` ago and that is otherwise idle. */
  async function seedChat(company: Awaited<ReturnType<typeof seedCompany>>, input: {
    quietMinutes?: number;
    status?: string;
    lastDirection?: "inbound" | "outbound";
    threadId?: string;
    isDirectMessage?: boolean;
  } = {}) {
    const at = minutesAgo(input.quietMinutes ?? 90);
    const [issue] = await db.insert(issues).values({
      companyId: company.companyId, title: "Telegram conversation", status: input.status ?? "in_review", priority: "medium",
      assigneeAgentId: company.agentId, originKind: "chat_channel", createdAt: at, updatedAt: at,
    }).returning();
    const threadId = input.threadId ?? `telegram:${Math.floor(Math.random() * 1e9)}`;
    const [conversation] = await db.insert(chatConversations).values({
      companyId: company.companyId, endpointId: company.endpointId, issueId: issue!.id,
      externalConversationId: threadId.split(":").slice(0, 2).join(":"), externalThreadId: threadId,
      externalLabel: "Alex", isDirectMessage: input.isDirectMessage ?? true, state: "active",
      lastActivityAt: at, createdAt: at, updatedAt: at,
    }).returning();
    await db.insert(chatMessageLinks).values([
      { companyId: company.companyId, endpointId: company.endpointId, conversationId: conversation!.id, providerMessageId: `in-${randomUUID()}`, direction: "inbound", createdAt: new Date(at.getTime() - 60_000) },
      { companyId: company.companyId, endpointId: company.endpointId, conversationId: conversation!.id, providerMessageId: `out-${randomUUID()}`, direction: input.lastDirection ?? "outbound", createdAt: at },
    ]);
    return { issue: issue!, conversation: conversation! };
  }

  async function candidateIds(issueId: string) {
    return (await findQuietChatCandidates(db, { now: new Date(), limit: 10, issueId })).map((row) => row.issueId);
  }

  it("finds a quiet chat whose agent had the last word", async () => {
    const company = await seedCompany();
    const chat = await seedChat(company);
    expect(await candidateIds(chat.issue.id)).toEqual([chat.issue.id]);
  });

  it("skips a chat waiting for the person, blocked, or not quiet long enough", async () => {
    const company = await seedCompany();
    const personHasLastWord = await seedChat(company, { lastDirection: "inbound" });
    const blocked = await seedChat(company, { status: "blocked" });
    const recent = await seedChat(company, { quietMinutes: 10 });
    const done = await seedChat(company, { status: "done" });
    for (const chat of [personHasLastWord, blocked, recent, done]) expect(await candidateIds(chat.issue.id)).toEqual([]);
  });

  it("skips a chat with a running or queued run, or a pending wakeup", async () => {
    const company = await seedCompany();
    const running = await seedChat(company);
    await db.insert(heartbeatRuns).values({ companyId: company.companyId, agentId: company.agentId, scopeKind: "issue", issueId: running.issue.id, status: "running" });
    const queued = await seedChat(company);
    await db.insert(heartbeatRuns).values({ companyId: company.companyId, agentId: company.agentId, scopeKind: "issue", issueId: queued.issue.id, status: "queued" });
    const woken = await seedChat(company);
    await db.insert(agentWakeupRequests).values({ companyId: company.companyId, agentId: company.agentId, source: "automation", status: "queued", payload: { issueId: woken.issue.id } });
    for (const chat of [running, queued, woken]) expect(await candidateIds(chat.issue.id)).toEqual([]);
  });

  it("skips a chat with a pending card, question or approval", async () => {
    const company = await seedCompany();
    const card = await seedChat(company);
    await db.insert(issueThreadInteractions).values({ companyId: company.companyId, issueId: card.issue.id, kind: "ask_user_questions", status: "pending", payload: { version: 1, questions: [] } as never });
    const approval = await seedChat(company);
    const [pending] = await db.insert(approvals).values({ companyId: company.companyId, type: "hire_agent", status: "pending", payload: {} }).returning();
    await db.insert(issueApprovals).values({ companyId: company.companyId, issueId: approval.issue.id, approvalId: pending!.id });
    for (const chat of [card, approval]) expect(await candidateIds(chat.issue.id)).toEqual([]);
    // A resolved card no longer holds the chat open.
    await db.update(issueThreadInteractions).set({ status: "answered" }).where(eq(issueThreadInteractions.issueId, card.issue.id));
    expect(await candidateIds(card.issue.id)).toEqual([card.issue.id]);
  });

  it("follows the channel setting: off, or a longer wait", async () => {
    const off = await seedCompany({ setup: { quietChatCloseMinutes: 0 } });
    const offChat = await seedChat(off);
    expect(await candidateIds(offChat.issue.id)).toEqual([]);
    const longer = await seedCompany({ setup: { quietChatCloseMinutes: 120 } });
    const notYet = await seedChat(longer, { quietMinutes: 90 });
    expect(await candidateIds(notYet.issue.id)).toEqual([]);
    const quietEnough = await seedChat(longer, { quietMinutes: 150 });
    expect(await candidateIds(quietEnough.issue.id)).toEqual([quietEnough.issue.id]);
  });

  it("closes silently: completed conversation, done task, system comment, activity, nothing published", async () => {
    const company = await seedCompany();
    const chat = await seedChat(company);
    const result = await chatQuietCloseService(db).sweep();
    expect(result.locked).toBe(true);
    expect(result.closed).toBeGreaterThanOrEqual(1);
    const [conversation] = await db.select().from(chatConversations).where(eq(chatConversations.id, chat.conversation.id));
    expect(conversation!.state).toBe("completed");
    const [issue] = await db.select().from(issues).where(eq(issues.id, chat.issue.id));
    expect(issue!.status).toBe("done");
    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, chat.issue.id));
    expect(comments.map((comment) => comment.body)).toContain(quietCloseComment(30));
    expect(comments.find((comment) => comment.body === quietCloseComment(30))?.authorType).toBe("system");
    const activity = await db.select().from(activityLog).where(and(eq(activityLog.companyId, company.companyId), eq(activityLog.action, QUIET_CHAT_CLOSE_ACTION)));
    expect(activity).toHaveLength(1);
    expect(activity[0]!.details).toMatchObject({ conversationId: chat.conversation.id, minutes: 30 });
    // The customer or staff member sees nothing: no message is queued to the chat.
    expect(await db.select().from(chatPublications).where(eq(chatPublications.conversationId, chat.conversation.id))).toEqual([]);
  });

  /** The person's /close (or /new) was published: the conversation is completed, its task left open. */
  async function closeFromChat(chat: Awaited<ReturnType<typeof seedChat>>, command: "close" | "new" = "close") {
    const at = new Date(chat.conversation.lastActivityAt!.getTime());
    await db.insert(chatPublications).values({
      companyId: chat.conversation.companyId, endpointId: chat.conversation.endpointId, conversationId: chat.conversation.id,
      issueId: chat.issue.id, idempotencyKey: `control:${command}:${randomUUID()}`, state: "published",
      payload: { classification: "external", source: "task_control", text: "This chat conversation is closed." } as never,
      publishedAt: at, createdAt: at, updatedAt: at,
    });
    await db.update(chatConversations).set({ state: "completed" }).where(eq(chatConversations.id, chat.conversation.id));
  }

  it("settles the open task of a conversation the person closed with /close or /new", async () => {
    const company = await seedCompany();
    // The person's command can be the last message; they closed the chat themselves.
    const closed = await seedChat(company, { status: "in_progress", lastDirection: "inbound" });
    await closeFromChat(closed);
    const renewed = await seedChat(company, { status: "in_progress" });
    await closeFromChat(renewed, "new");
    expect(await candidateIds(closed.issue.id)).toEqual([closed.issue.id]);
    expect(await candidateIds(renewed.issue.id)).toEqual([renewed.issue.id]);

    await chatQuietCloseService(db).sweep();
    for (const chat of [closed, renewed]) {
      const [conversation] = await db.select().from(chatConversations).where(eq(chatConversations.id, chat.conversation.id));
      expect(conversation!.state).toBe("completed");
      const [issue] = await db.select().from(issues).where(eq(issues.id, chat.issue.id));
      expect(issue!.status).toBe("done");
      const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, chat.issue.id));
      expect(comments.find((comment) => comment.body === closedChatTaskComment(30))?.authorType).toBe("system");
      const activity = await db.select().from(activityLog).where(and(eq(activityLog.entityId, chat.issue.id), eq(activityLog.action, QUIET_CHAT_CLOSE_ACTION)));
      expect(activity).toHaveLength(1);
      expect(activity[0]!.details).toMatchObject({ conversationId: chat.conversation.id, conversationClosedFromChat: true });
      // Only the person's own control reply exists; the close sends nothing new.
      const sent = await db.select().from(chatPublications).where(eq(chatPublications.conversationId, chat.conversation.id));
      expect(sent.map((row) => row.idempotencyKey.split(":")[0])).toEqual(["control"]);
    }
  });

  it("leaves a completed conversation alone unless a /close or /new completed it, and only when no other conversation is open", async () => {
    const company = await seedCompany();
    const otherwiseCompleted = await seedChat(company, { status: "in_progress" });
    await db.update(chatConversations).set({ state: "completed" }).where(eq(chatConversations.id, otherwiseCompleted.conversation.id));
    const notQuiet = await seedChat(company, { status: "in_progress", quietMinutes: 10 });
    await closeFromChat(notQuiet);
    const unpublished = await seedChat(company, { status: "in_progress" });
    await closeFromChat(unpublished);
    await db.update(chatPublications).set({ state: "failed" }).where(eq(chatPublications.conversationId, unpublished.conversation.id));
    const shared = await seedChat(company, { status: "in_progress" });
    await closeFromChat(shared);
    await db.insert(chatConversations).values({
      companyId: company.companyId, endpointId: company.endpointId, issueId: shared.issue.id,
      externalConversationId: shared.conversation.externalConversationId, externalThreadId: shared.conversation.externalThreadId,
      sessionGeneration: 2, externalLabel: "Alex", isDirectMessage: true, state: "active", lastActivityAt: minutesAgo(90),
    });
    for (const chat of [otherwiseCompleted, notQuiet, unpublished, shared]) expect(await candidateIds(chat.issue.id)).toEqual([]);
  });

  it("settles a task closed from the chat once: reopened later, it stays open", async () => {
    const company = await seedCompany();
    const chat = await seedChat(company, { status: "in_progress" });
    await closeFromChat(chat);
    await chatQuietCloseService(db).sweep();
    expect((await db.select().from(issues).where(eq(issues.id, chat.issue.id)))[0]!.status).toBe("done");
    // A person's comment reopens the finished task and the agent leaves it in progress; it then goes quiet again.
    await db.update(issues).set({ status: "in_progress", updatedAt: minutesAgo(40) }).where(eq(issues.id, chat.issue.id));
    expect(await candidateIds(chat.issue.id)).toEqual([]);
    await chatQuietCloseService(db).sweep();
    expect((await db.select().from(issues).where(eq(issues.id, chat.issue.id)))[0]!.status).toBe("in_progress");
    const activity = await db.select().from(activityLog).where(and(eq(activityLog.entityId, chat.issue.id), eq(activityLog.action, QUIET_CHAT_CLOSE_ACTION)));
    expect(activity).toHaveLength(1);
  });

  it("reads the rules again before settling a task closed from the chat", async () => {
    const company = await seedCompany();
    const chat = await seedChat(company, { status: "in_progress" });
    await closeFromChat(chat);
    const [candidate] = await findQuietChatCandidates(db, { now: new Date(), limit: 1, issueId: chat.issue.id });
    expect(candidate?.conversationState).toBe("completed");
    // A run was queued after the sweep read its candidates.
    await db.insert(heartbeatRuns).values({ companyId: company.companyId, agentId: company.agentId, scopeKind: "issue", issueId: chat.issue.id, status: "queued" });
    const closed = await db.transaction((tx) => chatQuietCloseService(db).closeCandidate(tx as never, candidate!, []));
    expect(closed).toBe(false);
    expect((await db.select().from(issues).where(eq(issues.id, chat.issue.id)))[0]!.status).toBe("in_progress");
    expect(await db.select().from(issueComments).where(eq(issueComments.issueId, chat.issue.id))).toEqual([]);
  });

  it("settles a task closed from the chat whichever of its tied completed conversations the sweep read", async () => {
    const company = await seedCompany();
    const chat = await seedChat(company, { status: "in_progress" });
    await closeFromChat(chat);
    // The person used /new, then /close on the next session: two completed conversations, same last activity.
    const next = await seedChat(company, { status: "in_progress" });
    await closeFromChat(next, "new");
    const at = chat.conversation.lastActivityAt!;
    await db.update(chatConversations).set({ issueId: chat.issue.id, sessionGeneration: 2, lastActivityAt: at }).where(eq(chatConversations.id, next.conversation.id));
    await db.update(chatPublications).set({ issueId: chat.issue.id }).where(eq(chatPublications.conversationId, next.conversation.id));
    const candidates = await findQuietChatCandidates(db, { now: new Date(), limit: 10, issueId: chat.issue.id });
    expect(candidates.map((row) => row.conversationId).sort()).toEqual([chat.conversation.id, next.conversation.id].sort());
    const rollback = new Error("rollback");
    for (const candidate of candidates) {
      let closed: boolean | undefined;
      await db.transaction(async (tx) => {
        closed = await chatQuietCloseService(db).closeCandidate(tx as never, candidate, []);
        throw rollback;
      }).catch((error) => { if (error !== rollback) throw error; });
      expect(closed).toBe(true);
    }
  });

  it("leaves surfaces that would not roll over open", async () => {
    const photon = await seedCompany({ provider: "imessage-photon" });
    const photonChat = await seedChat(photon, { threadId: "photon:chat-1" });
    const telegram = await seedCompany();
    const topic = await seedChat(telegram, { threadId: "telegram:-1001234:77", isDirectMessage: false });
    expect(await candidateIds(photonChat.issue.id)).toEqual([]);
    await chatQuietCloseService(db).sweep();
    const [topicConversation] = await db.select().from(chatConversations).where(eq(chatConversations.id, topic.conversation.id));
    expect(topicConversation!.state).toBe("active");
  });

  it("closes at most one batch per sweep", async () => {
    // Close what earlier cases left eligible, so only this case's chats remain.
    while ((await chatQuietCloseService(db, { batchSize: 50 }).sweep()).closed > 0) { /* drain */ }
    const company = await seedCompany();
    await seedChat(company);
    await seedChat(company);
    await seedChat(company);
    const result = await chatQuietCloseService(db, { batchSize: 2 }).sweep();
    expect(result.examined).toBe(2);
    expect(result.closed).toBe(2);
    expect((await chatQuietCloseService(db, { batchSize: 2 }).sweep()).closed).toBe(1);
  });

  it("does nothing while another sweep holds the lock", async () => {
    const company = await seedCompany();
    const chat = await seedChat(company);
    let release!: () => void;
    let locked!: () => void;
    const held = new Promise<void>((resolve) => { locked = resolve; });
    const holder = db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${"chat-quiet-close-sweep"}, 0))`);
      locked();
      await new Promise<void>((resolve) => { release = resolve; });
    });
    await held;
    try {
      const result = await chatQuietCloseService(db).sweep();
      expect(result).toMatchObject({ locked: false, closed: 0 });
      const [conversation] = await db.select().from(chatConversations).where(eq(chatConversations.id, chat.conversation.id));
      expect(conversation!.state).toBe("active");
    } finally {
      release();
      await holder;
    }
  });

  it("lists one Chats row per chat, with its sessions and filed requests (Chats view)", async () => {
    const company = await seedCompany();
    const first = await seedChat(company, { status: "done", threadId: "telegram:424242" });
    await db.update(chatConversations).set({ state: "completed" }).where(eq(chatConversations.id, first.conversation.id));
    const [secondIssue] = await db.insert(issues).values({ companyId: company.companyId, title: "Telegram conversation", status: "todo", priority: "medium", assigneeAgentId: company.agentId, originKind: "chat_channel" }).returning();
    const [second] = await db.insert(chatConversations).values({
      companyId: company.companyId, endpointId: company.endpointId, issueId: secondIssue!.id,
      externalConversationId: first.conversation.externalConversationId, externalThreadId: first.conversation.externalThreadId,
      sessionGeneration: 2, externalLabel: "Alex", isDirectMessage: true, state: "active", lastActivityAt: new Date(),
    }).returning();
    const [request] = await db.insert(issues).values({ companyId: company.companyId, title: "Feature request: Bulk SMS", status: "backlog", priority: "medium", originKind: "manual", originId: chatCustomerRequestOriginId(first.conversation.id) }).returning();
    await seedChat(company, { threadId: "telegram:515151" });

    const rows = await chatsViewService(db).listChats(company.companyId);
    expect(rows).toHaveLength(2);
    const chat = rows.find((row) => row.externalThreadId === "telegram:424242")!;
    expect(chat).toMatchObject({ sessionCount: 2, openRequestCount: 1, latestIssueId: second!.issueId, state: "active", agentId: company.agentId, provider: "telegram" });
    const detail = await chatsViewService(db).chatDetail(company.companyId, chat.key);
    expect(detail.sessions.map((session) => session.sessionGeneration)).toEqual([2, 1]);
    expect(detail.requests.map((row) => row.issueId)).toEqual([request!.id]);
    // Another company's key finds nothing.
    await expect(chatsViewService(db).chatDetail(randomUUID(), chat.key)).rejects.toMatchObject({ status: 404 });
  });
});
