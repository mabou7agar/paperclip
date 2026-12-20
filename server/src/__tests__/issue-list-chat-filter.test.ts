import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { companies, createDb, issues } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { issueService } from "../services/issues.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("issue list chat filter", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const companyId = randomUUID();
  const workId = randomUUID();
  const chatId = randomUUID();

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-issue-list-chat-filter-");
    db = createDb(tempDb.connectionString);
    await db.insert(companies).values({ id: companyId, name: "Chats filter", issuePrefix: `F${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}` });
    await db.insert(issues).values([
      { id: workId, companyId, title: "Real work", status: "todo", priority: "medium", createdByUserId: "owner-user", originKind: "manual" },
      // Rows inserted directly skip issueService.create; give the chat task the
      // scope create derives for a chat_channel origin ("agent", not the column default "board").
      { id: chatId, companyId, title: "Telegram conversation", status: "todo", priority: "medium", createdByUserId: "owner-user", originKind: "chat_channel", originId: "endpoint:thread:1", scope: "agent" },
    ]);
  }, 30_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  const ids = (rows: Array<{ id: string }>) => rows.map((row) => row.id).sort();

  it("keeps chat tasks in the API default, for agents and other callers", async () => {
    expect(ids(await issueService(db).list(companyId))).toEqual([workId, chatId].sort());
  });

  it("leaves chat tasks out when a human view asks for it", async () => {
    expect(ids(await issueService(db).list(companyId, { excludeChats: true }))).toEqual([workId]);
  });

  it("still lists chat tasks when asked for them by origin", async () => {
    expect(ids(await issueService(db).list(companyId, { excludeChats: true, originKind: "chat_channel" }))).toEqual([chatId]);
  });

  it("shows chats on request even when agent-created tasks are hidden", async () => {
    expect(ids(await issueService(db).list(companyId, { includeAgentCreatedTasks: false }))).toEqual([workId]);
    expect(ids(await issueService(db).list(companyId, { includeAgentCreatedTasks: false, includeChats: true }))).toEqual([workId, chatId].sort());
  });
});
