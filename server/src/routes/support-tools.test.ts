import express, { type Request } from "express";
import type { Db } from "@paperclipai/db";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { errorHandler } from "../middleware/index.js";
import type { SupportToolContext } from "../services/customer-platform/support-tools.js";

const contextRef = vi.hoisted(() => ({ value: null as unknown }));
vi.mock("../services/customer-platform/support-tools.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/customer-platform/support-tools.js")>()),
  supportToolContext: async () => contextRef.value,
  wakeCommentSender: async () => ({ text: "hi", rows: { Name: "Sara", "WhatsApp number": "+966500000000", "Provider ID": "whatsapp:966500000000" } }),
}));

const { supportToolRoutes } = await import("./support-tools.js");
const { pickStaffDatabase } = await import("../services/customer-platform/connections.js");
const { resolvePlatformProfile } = await import("../services/customer-platform/platform-api.js");

/** A company profile with three info topics (the existing company's are written by migration 0469). */
const PROFILE = resolvePlatformProfile({
  settingsPath: "/api/accounts/{accountId}/settings",
  accountNoun: { en: "academy", ar: "الأكاديمية" },
  infoTopics: [
    { id: "features", description: "Enabled modules and SMS", queries: [
      { name: "package", scope: "central", sql: "SELECT wp.can_use_api FROM website_package wp WHERE wp.website_id = ? LIMIT 1" },
      { name: "sms", scope: "tenant", sql: "SELECT val FROM settings LIMIT 1" },
    ] },
    { id: "subscription", description: "Plan and dates", queries: [{ name: "subscription", scope: "central", sql: "SELECT p.title FROM packages p WHERE p.website_id = ? LIMIT 1" }] },
    { id: "status", description: "Active and domains", queries: [{ name: "status", scope: "central", sql: "SELECT w.status AS academy_status FROM websites w WHERE w.id = ?" }] },
  ],
});

const COMPANY = "11111111-1111-4111-8111-111111111111";
const SOURCE = "22222222-2222-4222-8222-222222222222";
const MAIN = { id: "33333333-3333-4333-8333-333333333333", name: "MAIN" };
const REPORTING = { id: "44444444-4444-4444-8444-444444444444", name: "Reporting" };
const agentActor = { type: "agent", agentId: "a-1", companyId: COMPANY, runId: "r-1", source: "agent_jwt" } as unknown as Request["actor"];

function context(overrides: Partial<SupportToolContext> = {}): SupportToolContext {
  return {
    companyId: COMPANY, agentId: "a-1", runId: "r-1",
    issue: { id: "i-1", identifier: "OSA-644", title: "t", projectId: "p-1", sourceTrust: { preset: "low_trust_review" }, executionPolicy: null },
    agent: { id: "a-1", name: "Customer Support", adapterType: "claude_local", adapterConfig: { restrictedTools: { allow: ["academy_info", "file_customer_request"] } } },
    allowedTools: ["academy_info", "file_customer_request"], restricted: true,
    conversation: { id: "c-1", endpointId: "e-1", provider: "whatsapp", label: "Test Academy", isDirectMessage: false, endpointAssignedAgentId: "pm-1", endpointSetup: {}, sponsorUserId: "owner" },
    clientGroup: { academyName: "Test Academy", academyId: "48", introducedByUserId: "owner", introducedAt: "2026-11-28T00:00:00Z", source: "group_command" },
    wakeCommentId: "cm-1",
    ...overrides,
  };
}

function fixture() {
  const queries = { run: vi.fn(), schema: vi.fn(), resolveTenantDatabase: vi.fn(), queriesInRun: vi.fn() };
  const customerRequests = { file: vi.fn().mockResolvedValue({ reference: "OSA-700", issueId: "i-700", replayed: false }) };
  const allowed: Array<{ id: string; name: string }> = [];
  const connections = {
    academyDataSourceId: vi.fn().mockResolvedValue(SOURCE),
    staffDatabases: vi.fn(async () => allowed),
    // The real allow-list rule, over the databases this agent is allowed on.
    resolveStaffDatabase: vi.fn(async (_company: string, _agent: string, name: unknown) => pickStaffDatabase(allowed, name)),
  };
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.actor = agentActor; next(); });
  const platformApi = { profile: vi.fn(async () => PROFILE) };
  app.use("/api", supportToolRoutes({} as Db, { connections: connections as never, queries: queries as never, customerRequests: customerRequests as never, platformApi }));
  app.use(errorHandler);
  return { app, queries, customerRequests, connections, allowed, platformApi };
}

const call = (name: string, args: Record<string, unknown>) => ({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });

beforeEach(() => { contextRef.value = context(); });

describe("customer tools", () => {
  it("lists only the agent's allowed tools", async () => {
    const f = fixture();
    const res = await request(f.app).post("/api/mcp/customer-tools").send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(res.body.result.tools.map((tool: { name: string }) => tool.name)).toEqual(["academy_info", "file_customer_request"]);
    contextRef.value = context({ allowedTools: ["academy_info"] });
    const limited = await request(f.app).post("/api/mcp/customer-tools").send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(limited.body.result.tools.map((tool: { name: string }) => tool.name)).toEqual(["academy_info"]);
    const refused = await request(f.app).post("/api/mcp/customer-tools").send(call("file_customer_request", { kind: "issue", title: "SMS", details: "x" }));
    expect(refused.body.result.isError).toBe(true);
    expect(f.customerRequests.file).not.toHaveBeenCalled();
  });

  it("binds the info tool to the conversation's account and ignores any account in the arguments (old name academy_info)", async () => {
    const f = fixture();
    f.queries.run.mockResolvedValue({ columns: ["academy_status"], rows: [[1]], rowCount: 1, truncated: false, maskedColumns: [], durationMs: 2 });
    const res = await request(f.app).post("/api/mcp/customer-tools").send(call("academy_info", { question: "status", accountId: "999" }));
    expect(res.body.result.structuredContent).toMatchObject({ question: "status", accountId: "48", results: { status: { rows: [{ academy_status: 1 }] } } });
    expect(f.queries.run).toHaveBeenCalledWith(expect.objectContaining({ accountId: "48", databaseId: SOURCE, scope: "central", tool: "account_info", question: "status", params: [48] }));
    expect(f.queries.run.mock.calls.every(([input]) => input.accountId === "48")).toBe(true);
  });

  it("lists the info tool under the allowed name with the company's questions, and accepts the new name for an old grant", async () => {
    const f = fixture();
    const res = await request(f.app).post("/api/mcp/customer-tools").send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const info = res.body.result.tools[0];
    expect(info.name).toBe("academy_info");
    expect(info.inputSchema.properties.question.enum).toEqual(["features", "subscription", "status"]);
    expect(info.description).toContain("'subscription' (Plan and dates)");
    f.queries.run.mockResolvedValue({ columns: ["title"], rows: [["Pro"]], rowCount: 1, truncated: false, maskedColumns: [], durationMs: 1 });
    const renamed = await request(f.app).post("/api/mcp/customer-tools").send(call("account_info", { question: "subscription" }));
    expect(renamed.body.result.structuredContent).toMatchObject({ question: "subscription", results: { subscription: { rows: [{ title: "Pro" }] } } });
  });

  it("refuses a question the company did not configure", async () => {
    const f = fixture();
    const res = await request(f.app).post("/api/mcp/customer-tools").send(call("academy_info", { question: "revenue" }));
    expect(res.body.result.isError).toBe(true);
    expect(res.body.result.content[0].text).toBe("question must be one of 'features', 'subscription', 'status'.");
    expect(f.queries.run).not.toHaveBeenCalled();
  });

  it("reads only the customer data source, and answers unknown when none is set", async () => {
    const f = fixture();
    f.queries.run.mockResolvedValue({ columns: [], rows: [], rowCount: 0, truncated: false, maskedColumns: [], durationMs: 1 });
    await request(f.app).post("/api/mcp/customer-tools").send(call("academy_info", { question: "features", database: "Reporting" }));
    expect(f.queries.run.mock.calls.length).toBeGreaterThan(0);
    expect(f.queries.run.mock.calls.every(([input]) => input.databaseId === SOURCE)).toBe(true);
    expect(f.connections.resolveStaffDatabase).not.toHaveBeenCalled();
    f.queries.run.mockClear();
    f.connections.academyDataSourceId.mockResolvedValue(null);
    const unset = await request(f.app).post("/api/mcp/customer-tools").send(call("academy_info", { question: "subscription" }));
    expect(unset.body.result.structuredContent).toMatchObject({ question: "subscription", accountId: "48", unknown: true });
    expect(f.queries.run).not.toHaveBeenCalled();
  });

  it("refuses the info tool when no account is linked to the conversation", async () => {
    const f = fixture();
    contextRef.value = context({ clientGroup: null });
    const res = await request(f.app).post("/api/mcp/customer-tools").send(call("academy_info", { question: "features", academyId: "48" }));
    expect(res.body.result.isError).toBe(true);
    expect(res.body.result.content[0].text).toMatch(/No academy is linked/);
    expect(f.queries.run).not.toHaveBeenCalled();
  });

  it("files a customer request with the sender taken from the inbound message and returns only the reference", async () => {
    const f = fixture();
    const res = await request(f.app).post("/api/mcp/customer-tools").send(call("file_customer_request", { kind: "feature", title: "Bulk SMS", details: "نريد إرسال رسائل جماعية" }));
    expect(res.body.result.structuredContent).toEqual({ reference: "OSA-700", kind: "feature", message: "Filed for the team. Share the reference with the customer and tell them they will get an update in this chat when it is finished. Never promise that someone will call or contact them." });
    expect(f.customerRequests.file).toHaveBeenCalledWith(contextRef.value, { kind: "feature", title: "Bulk SMS", details: "نريد إرسال رسائل جماعية" },
      { Name: "Sara", "WhatsApp number": "+966500000000", "Provider ID": "whatsapp:966500000000" }, PROFILE.accountNoun);
  });
});

describe("account_action", () => {
  it("routes to the account action service with the run's context, and is hidden unless allowed", async () => {
    const accountActions = { run: vi.fn().mockResolvedValue({ status: "ok", accountId: "48", settings: {} }) };
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.actor = agentActor; next(); });
    const f = fixture();
    app.use("/api", supportToolRoutes({} as Db, { connections: f.connections as never, queries: f.queries as never, customerRequests: f.customerRequests as never, accountActions }));
    app.use(errorHandler);
    const hidden = await request(app).post("/api/mcp/customer-tools").send(call("academy_action", { action: "list" }));
    expect(hidden.body.result.isError).toBe(true);
    expect(accountActions.run).not.toHaveBeenCalled();
    contextRef.value = context({ allowedTools: ["academy_info", "file_customer_request", "academy_action"] });
    const listed = await request(app).post("/api/mcp/customer-tools").send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(listed.body.result.tools.map((tool: { name: string }) => tool.name)).toContain("academy_action");
    const res = await request(app).post("/api/mcp/customer-tools").send(call("academy_action", { action: "list" }));
    expect(res.body.result.structuredContent).toMatchObject({ status: "ok", accountId: "48" });
    // The new name reaches the same service for an agent still granted the old one.
    await request(app).post("/api/mcp/customer-tools").send(call("account_action", { action: "list" }));
    expect(accountActions.run).toHaveBeenCalledTimes(2);
    expect(accountActions.run).toHaveBeenCalledWith(expect.objectContaining({ companyId: COMPANY, clientGroup: expect.objectContaining({ academyId: "48" }) }), { action: "list" });
  });

  it("answers that it is unavailable when the instance has no account action service", async () => {
    contextRef.value = context({ allowedTools: ["academy_action"] });
    const f = fixture();
    const res = await request(f.app).post("/api/mcp/customer-tools").send(call("academy_action", { action: "list" }));
    expect(res.body.result.isError).toBe(true);
    expect(res.body.result.content[0].text).toMatch(/cannot be changed from here yet/);
  });
});

describe("staff database tools", () => {
  const staff = () => context({ restricted: false, allowedTools: [], issue: { ...context().issue, sourceTrust: null } });
  const rows = { columns: ["id"], rows: [[1]], rowCount: 1, truncated: false, maskedColumns: [], durationMs: 3 };

  it("are hidden from a restricted agent even when allowed", async () => {
    const f = fixture();
    f.allowed.push(MAIN);
    const res = await request(f.app).post("/api/mcp/database-tools").send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(res.body.result.tools).toEqual([]);
    const refused = await request(f.app).post("/api/mcp/database-tools").send(call("osarh_db_query", { academyId: "48", sql: "SELECT 1" }));
    expect(refused.body.result.isError).toBe(true);
    expect(f.queries.run).not.toHaveBeenCalled();
  });

  it("are hidden from a staff agent allowed on no database", async () => {
    const f = fixture();
    contextRef.value = staff();
    const res = await request(f.app).post("/api/mcp/database-tools").send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(res.body.result.tools).toEqual([]);
    const refused = await request(f.app).post("/api/mcp/database-tools").send(call("osarh_db_query", { academyId: "48", sql: "SELECT 1" }));
    expect(refused.body.result.isError).toBe(true);
    expect(f.queries.run).not.toHaveBeenCalled();
  });

  it("lets the database tools query the central database", async () => {
    const f = fixture();
    contextRef.value = staff();
    f.allowed.push(MAIN);
    f.queries.run.mockResolvedValue(rows);
    await request(f.app).post("/api/mcp/database-tools").send(call("customer_db_query", { scope: "central", sql: "SELECT id FROM packages LIMIT 1" }));
    expect(f.queries.run).toHaveBeenLastCalledWith(expect.objectContaining({ scope: "central", accountId: null, tool: "customer_db_query" }));
  });

  it("use the only allowed database without a database argument", async () => {
    const f = fixture();
    contextRef.value = staff();
    f.allowed.push(MAIN);
    const list = await request(f.app).post("/api/mcp/database-tools").send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(list.body.result.tools.map((tool: { name: string }) => tool.name)).toEqual(["customer_db_query", "customer_db_schema", "account_info"]);
    expect(list.body.result.tools[0].inputSchema.properties.database).toBeUndefined();
    f.queries.run.mockResolvedValue(rows);
    const res = await request(f.app).post("/api/mcp/database-tools").send(call("customer_db_query", { accountId: "48", sql: "SELECT id FROM users LIMIT 1" }));
    expect(res.body.result.structuredContent).toMatchObject({ columns: ["id"], rowCount: 1 });
    expect(f.queries.run).toHaveBeenCalledWith(expect.objectContaining({ accountId: "48", databaseId: MAIN.id, scope: "tenant", tool: "customer_db_query" }));
    // The old name and the old academyId argument still work.
    await request(f.app).post("/api/mcp/database-tools").send(call("osarh_db_query", { academyId: "49", sql: "SELECT 1" }));
    expect(f.queries.run).toHaveBeenLastCalledWith(expect.objectContaining({ accountId: "49", scope: "tenant" }));
  });

  it("take a database argument when allowed on more than one, and refuse others", async () => {
    const f = fixture();
    contextRef.value = staff();
    f.allowed.push(MAIN, REPORTING);
    const list = await request(f.app).post("/api/mcp/database-tools").send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(list.body.result.tools[0].inputSchema.properties.database).toEqual({ type: "string", enum: ["MAIN", "Reporting"] });
    f.queries.run.mockResolvedValue(rows);
    f.queries.schema.mockResolvedValue({ database: "osarh_platform", tables: [], truncated: false });
    await request(f.app).post("/api/mcp/database-tools").send(call("osarh_db_query", { academyId: "48", sql: "SELECT 1", database: "reporting" }));
    expect(f.queries.run).toHaveBeenLastCalledWith(expect.objectContaining({ databaseId: REPORTING.id }));
    await request(f.app).post("/api/mcp/database-tools").send(call("osarh_db_schema", { scope: "central", database: "MAIN" }));
    expect(f.queries.schema).toHaveBeenLastCalledWith(expect.objectContaining({ databaseId: MAIN.id, scope: "central" }));
    const unnamed = await request(f.app).post("/api/mcp/database-tools").send(call("osarh_db_query", { academyId: "48", sql: "SELECT 1" }));
    expect(unnamed.body.result).toMatchObject({ isError: true, content: [{ text: "Name the database to use: MAIN, Reporting." }] });
    const other = await request(f.app).post("/api/mcp/database-tools").send(call("osarh_db_query", { academyId: "48", sql: "SELECT 1", database: "Billing" }));
    expect(other.body.result).toMatchObject({ isError: true, content: [{ text: "You are not allowed to query that database." }] });
    expect(f.queries.run).toHaveBeenCalledTimes(1);
  });
});

describe("staff mode (role-routed team chats)", () => {
  const ALL = ["account_info", "file_customer_request", "account_action", "ask_database_admin"];
  const staffContext = (overrides: Partial<SupportToolContext> = {}) => context({
    mode: "staff", allowedTools: ALL, clientGroup: null,
    issue: { ...context().issue, sourceTrust: null },
    conversation: { ...context().conversation!, isDirectMessage: true, label: "Sara" },
    ...overrides,
  });
  const listNames = async (app: express.Express) =>
    (await request(app).post("/api/mcp/customer-tools").send({ jsonrpc: "2.0", id: 1, method: "tools/list" })).body.result.tools as Array<{ name: string; inputSchema: { required: string[]; properties: Record<string, unknown> } }>;

  it("offers the staff tools only in staff mode; a client group never sees ask_database_admin or an accountId", async () => {
    const f = fixture();
    contextRef.value = context({ allowedTools: ALL });
    const customer = await listNames(f.app);
    expect(customer.map((tool) => tool.name)).toEqual(["account_info", "file_customer_request", "account_action"]);
    for (const tool of customer) expect(tool.inputSchema.properties.accountId).toBeUndefined();
    const refused = await request(f.app).post("/api/mcp/customer-tools").send(call("ask_database_admin", { question: "Why is login slow?" }));
    expect(refused.body.result.isError).toBe(true);

    contextRef.value = staffContext();
    const staff = await listNames(f.app);
    expect(staff.map((tool) => tool.name)).toEqual(ALL);
    expect(staff.find((tool) => tool.name === "account_info")!.inputSchema.required).toEqual(["accountId", "question"]);
    expect(staff.find((tool) => tool.name === "account_action")!.inputSchema.required).toEqual(["action", "accountId"]);
    // Still only what the agent is allowed.
    contextRef.value = staffContext({ allowedTools: ["account_info"] });
    expect((await listNames(f.app)).map((tool) => tool.name)).toEqual(["account_info"]);
  });

  it("answers account_info for the named account with the configured topics only, and validates accountId", async () => {
    const f = fixture();
    contextRef.value = staffContext();
    f.queries.run.mockResolvedValue({ columns: ["academy_status"], rows: [[1]], rowCount: 1, truncated: false, maskedColumns: [], durationMs: 2 });
    const res = await request(f.app).post("/api/mcp/customer-tools").send(call("account_info", { accountId: "77", question: "status" }));
    expect(res.body.result.structuredContent).toMatchObject({ question: "status", accountId: "77" });
    expect(f.queries.run).toHaveBeenCalledWith(expect.objectContaining({ accountId: "77", databaseId: SOURCE, scope: "central", question: "status" }));
    f.queries.run.mockClear();
    for (const args of [{ question: "status" }, { accountId: "0", question: "status" }, { accountId: "48; DROP", question: "status" }, { accountId: "48", question: "revenue" }]) {
      const bad = await request(f.app).post("/api/mcp/customer-tools").send(call("account_info", args));
      expect(bad.body.result.isError).toBe(true);
    }
    expect(f.queries.run).not.toHaveBeenCalled();
    // No free SQL in staff mode either: the staff database tools stay off for a restricted agent.
    const sqlTools = await request(f.app).post("/api/mcp/database-tools").send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(sqlTools.body.result.tools).toEqual([]);
  });

  it("passes account_action to the service with the staff-mode context and the arguments as given", async () => {
    const accountActions = { run: vi.fn().mockResolvedValue({ status: "ok", accountId: "77", settings: {} }) };
    const f = fixture();
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.actor = agentActor; next(); });
    app.use("/api", supportToolRoutes({} as Db, { connections: f.connections as never, queries: f.queries as never, customerRequests: f.customerRequests as never, accountActions, platformApi: f.platformApi }));
    app.use(errorHandler);
    contextRef.value = staffContext();
    await request(app).post("/api/mcp/customer-tools").send(call("account_action", { action: "list", accountId: "77" }));
    expect(accountActions.run).toHaveBeenCalledWith(expect.objectContaining({ mode: "staff", clientGroup: null }), { action: "list", accountId: "77" });
  });

  it("sends ask_database_admin to the customer request service with the sender rows, and returns the reference", async () => {
    const f = fixture();
    const askDatabaseAdmin = vi.fn().mockResolvedValue({ reference: "OSA-801", issueId: "i-801", replayed: false });
    (f.customerRequests as unknown as { askDatabaseAdmin: typeof askDatabaseAdmin }).askDatabaseAdmin = askDatabaseAdmin;
    contextRef.value = staffContext();
    const res = await request(f.app).post("/api/mcp/customer-tools").send(call("ask_database_admin", { accountId: "77", question: "How many students logged in today?" }));
    expect(res.body.result.structuredContent).toMatchObject({ reference: "OSA-801" });
    expect(askDatabaseAdmin).toHaveBeenCalledWith(contextRef.value, { accountId: "77", question: "How many students logged in today?" },
      { Name: "Sara", "WhatsApp number": "+966500000000", "Provider ID": "whatsapp:966500000000" }, PROFILE.accountNoun);
    expect(JSON.stringify(res.body.result.structuredContent)).not.toContain("966500000000");
  });

  it("finds accounts by name in staff mode only, with the company's lookup and the escaped search text", async () => {
    const f = fixture();
    const SQL = "SELECT id, name FROM websites WHERE deleted_at IS NULL AND (name LIKE ? OR id IN (SELECT website_id FROM domains WHERE name LIKE ?)) LIMIT 10";
    (f.platformApi.profile as ReturnType<typeof vi.fn>).mockResolvedValue({ ...PROFILE, accountLookupSql: SQL });
    contextRef.value = staffContext({ allowedTools: [...ALL, "find_account"] });
    expect((await listNames(f.app)).map((tool) => tool.name)).toContain("find_account");
    f.queries.run.mockResolvedValue({ columns: ["id", "name"], rows: [[248, "{\"ar\":\"منسوج\",\"en\":\"Mansooj\"}"]], rowCount: 1, truncated: false, maskedColumns: [], durationMs: 3 });
    const res = await request(f.app).post("/api/mcp/customer-tools").send(call("find_account", { query: "منسوج" }));
    expect(res.body.result.structuredContent).toMatchObject({ status: "ok", count: 1, matches: [{ id: 248 }] });
    expect(f.queries.run).toHaveBeenCalledWith(expect.objectContaining({ scope: "central", accountId: null, sql: SQL, params: ["%منسوج%", "%منسوج%"], tool: "find_account" }));
    f.queries.run.mockClear();
    const short = await request(f.app).post("/api/mcp/customer-tools").send(call("find_account", { query: "x" }));
    expect(short.body.result.isError === true || short.body.result.structuredContent?.status === "invalid_query").toBe(true);
    contextRef.value = context({ allowedTools: [...ALL, "find_account"] });
    expect((await listNames(f.app)).map((tool) => tool.name)).not.toContain("find_account");
    const refused = await request(f.app).post("/api/mcp/customer-tools").send(call("find_account", { query: "منسوج" }));
    expect(refused.body.result.isError).toBe(true);
    expect(f.queries.run).not.toHaveBeenCalled();
  });

  it("offers read-only database lookups in staff mode only: central and tenant scope", async () => {
    const f = fixture();
    const allowed = [...ALL, "customer_db_query", "customer_db_schema"];
    contextRef.value = staffContext({ allowedTools: allowed });
    const names = (await listNames(f.app)).map((tool) => tool.name);
    expect(names).toEqual(expect.arrayContaining(["customer_db_query", "customer_db_schema"]));
    f.queries.run.mockResolvedValue({ columns: ["status"], rows: [["pending"]], rowCount: 1, truncated: false, maskedColumns: [], durationMs: 2 });
    const central = await request(f.app).post("/api/mcp/customer-tools").send(call("customer_db_query", { scope: "central", sql: "SELECT status FROM share_courses WHERE shared_by_website_id = ? LIMIT 5", params: [6242] }));
    expect(central.body.result.structuredContent).toMatchObject({ rows: [["pending"]] });
    expect(f.queries.run).toHaveBeenLastCalledWith(expect.objectContaining({ databaseId: SOURCE, scope: "central", accountId: null, params: [6242], tool: "staff_mode_db_query" }));
    await request(f.app).post("/api/mcp/customer-tools").send(call("customer_db_query", { accountId: "77", sql: "SELECT id FROM users LIMIT 1" }));
    expect(f.queries.run).toHaveBeenLastCalledWith(expect.objectContaining({ databaseId: SOURCE, scope: "tenant", accountId: "77" }));
    await request(f.app).post("/api/mcp/customer-tools").send(call("customer_db_schema", { scope: "central" }));
    expect(f.queries.schema).toHaveBeenLastCalledWith(expect.objectContaining({ databaseId: SOURCE, scope: "central", accountId: null }));

    f.queries.run.mockClear();
    contextRef.value = context({ allowedTools: allowed });
    expect((await listNames(f.app)).map((tool) => tool.name)).not.toContain("customer_db_query");
    const refused = await request(f.app).post("/api/mcp/customer-tools").send(call("customer_db_query", { scope: "central", sql: "SELECT 1" }));
    expect(refused.body.result.isError).toBe(true);
    expect(f.queries.run).not.toHaveBeenCalled();
  });

  it("keeps the client-group customer path unchanged even when staff tools are allowed", async () => {
    const f = fixture();
    contextRef.value = context({ allowedTools: ALL });
    f.queries.run.mockResolvedValue({ columns: ["academy_status"], rows: [[1]], rowCount: 1, truncated: false, maskedColumns: [], durationMs: 2 });
    const res = await request(f.app).post("/api/mcp/customer-tools").send(call("account_info", { question: "status", accountId: "999" }));
    expect(res.body.result.structuredContent).toMatchObject({ accountId: "48" });
    expect(f.queries.run.mock.calls.every(([input]) => input.accountId === "48" && input.tool === "account_info")).toBe(true);
  });
});

describe("plan_options", () => {
  const PLAN_PROFILE = resolvePlatformProfile({ settingsPath: "/api/accounts/{accountId}/settings", accountNoun: { en: "academy", ar: "الأكاديمية" }, planChanges: { enabled: true } });
  const PLAN = {
    websiteId: 48, academyName: { ar: "أكاديمية", en: "Test Academy" }, currency: "SAR", current: null,
    options: [{ packageId: 7, title: { ar: "احترافية", en: "Pro" }, pricePeriods: [{ pricePeriod: "yearly", mode: "new", amount: 900, vat: 135, total: 1035, start: "2026-12-01", end: "2027-12-01" }] }],
  };
  function planApp(profile = PLAN_PROFILE) {
    const planRequest = vi.fn(async (_method: string, accountId: string) => ({ ...PLAN, websiteId: Number(accountId) }));
    const platformApi = { profile: vi.fn(async () => profile), client: vi.fn(async () => ({ profile, planRequest }) as never) };
    const customerRequests = { file: vi.fn() };
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.actor = agentActor; next(); });
    app.use("/api", supportToolRoutes({} as Db, { connections: {} as never, queries: {} as never, customerRequests: customerRequests as never, platformApi }));
    app.use(errorHandler);
    return { app, planRequest };
  }
  const tools = async (app: express.Express) =>
    (await request(app).post("/api/mcp/customer-tools").send({ jsonrpc: "2.0", id: 1, method: "tools/list" })).body.result.tools as Array<{ name: string; inputSchema: { properties: Record<string, { enum?: string[] }>; required: string[] } }>;

  it("is listed only when allowed and plan changes are on, and then the request tool offers plan_upgrade", async () => {
    contextRef.value = context({ allowedTools: ["plan_options", "file_customer_request"] });
    const listed = await tools(planApp().app);
    expect(listed.map((tool) => tool.name)).toEqual(["plan_options", "file_customer_request"]);
    expect(listed[0]!.inputSchema.properties).toEqual({});
    expect(listed[1]!.inputSchema.properties.kind!.enum).toEqual(["issue", "feature", "plan_upgrade"]);
    expect(listed[1]!.inputSchema.properties).not.toHaveProperty("accountId");
    const off = await tools(planApp(resolvePlatformProfile({ settingsPath: "/api/accounts/{accountId}/settings" })).app);
    expect(off.map((tool) => tool.name)).toEqual(["file_customer_request"]);
    expect(off[0]!.inputSchema.properties.kind!.enum).toEqual(["issue", "feature"]);
    contextRef.value = context({ allowedTools: ["file_customer_request"] });
    expect((await tools(planApp().app))[0]!.inputSchema.properties.kind!.enum).toEqual(["issue", "feature"]);
  });

  it("reads the client group's account in customer mode and refuses any argument", async () => {
    contextRef.value = context({ allowedTools: ["plan_options"] });
    const { app, planRequest } = planApp();
    const res = await request(app).post("/api/mcp/customer-tools").send(call("plan_options", {}));
    expect(res.body.result.structuredContent).toMatchObject({ status: "ok", accountId: "48", options: [{ packageId: 7, pricePeriod: "yearly", total: 1035, mode: "new" }] });
    expect(planRequest).toHaveBeenCalledWith("GET", "48", "/plan");
    const other = await request(app).post("/api/mcp/customer-tools").send(call("plan_options", { accountId: "999" }));
    expect(other.body.result.isError).toBe(true);
    expect(planRequest).toHaveBeenCalledTimes(1);
    contextRef.value = context({ allowedTools: ["plan_options"], clientGroup: null });
    const unlinked = await request(app).post("/api/mcp/customer-tools").send(call("plan_options", {}));
    expect(unlinked.body.result.content[0].text).toMatch(/No academy is linked/);
  });

  it("takes the accountId in staff mode", async () => {
    contextRef.value = context({ mode: "staff", clientGroup: null, allowedTools: ["plan_options", "file_customer_request"] });
    const { app, planRequest } = planApp();
    const listed = await tools(app);
    expect(listed[0]!.inputSchema.required).toEqual(["accountId"]);
    expect(listed[1]!.inputSchema.properties).toHaveProperty("accountId");
    const res = await request(app).post("/api/mcp/customer-tools").send(call("plan_options", { accountId: "77" }));
    expect(res.body.result.structuredContent).toMatchObject({ accountId: "77" });
    expect(planRequest).toHaveBeenCalledWith("GET", "77", "/plan");
  });
});

describe("mail_status", () => {
  const MAIL_PROFILE = resolvePlatformProfile({
    ...PROFILE,
    mailLookup: {
      messagesSql: "SELECT purpose, status, failure_details, created_at FROM outbound_mail WHERE recipient_hash = ? AND (? IS NULL OR website_id = ?) ORDER BY id DESC LIMIT 20",
      blocksSql: "SELECT stream, suppressed, changed_at FROM mail_suppressions WHERE recipient_hash = ?",
    },
  });
  const ALL = ["account_info", "file_customer_request", "account_action", "ask_database_admin"];
  const staffContext = (overrides: Partial<SupportToolContext> = {}) => context({
    mode: "staff", allowedTools: ALL, clientGroup: null,
    issue: { ...context().issue, sourceTrust: null },
    conversation: { ...context().conversation!, isDirectMessage: true, label: "Sara" },
    ...overrides,
  });
  function mailFixture(profile = MAIL_PROFILE) {
    const f = fixture();
    f.platformApi.profile.mockResolvedValue(profile);
    return f;
  }
  const names = async (app: express.Express) =>
    (await request(app).post("/api/mcp/customer-tools").send({ jsonrpc: "2.0", id: 1, method: "tools/list" })).body.result.tools.map((tool: { name: string }) => tool.name);

  it("is listed only when the company set up the mail lookup", async () => {
    contextRef.value = context({ allowedTools: ["account_info", "mail_status"] });
    expect(await names(mailFixture(PROFILE).app)).toEqual(["account_info"]);
    expect(await names(mailFixture().app)).toEqual(["account_info", "mail_status"]);
  });

  it("customer mode: sends only the fingerprint, binds the conversation's account and ignores any other", async () => {
    const { createHash } = await import("node:crypto");
    const expected = createHash("sha256").update("sara@example.com").digest("hex");
    contextRef.value = context({ allowedTools: ["mail_status"] });
    const f = mailFixture();
    f.queries.run
      .mockResolvedValueOnce({ columns: ["purpose", "status", "failure_details", "created_at"], rows: [["auth", "suppressed", "{\"reason\":\"HardBounce\"}", "2026-12-01 10:00:00"]], rowCount: 1, truncated: false, maskedColumns: [], durationMs: 2 })
      .mockResolvedValueOnce({ columns: ["stream", "suppressed", "changed_at"], rows: [["outbound", 1, "2026-11-30 09:00:00"]], rowCount: 1, truncated: false, maskedColumns: [], durationMs: 1 });
    const res = await request(f.app).post("/api/mcp/customer-tools").send(call("mail_status", { email: "  Sara@Example.com " }));
    expect(res.body.result.structuredContent).toMatchObject({
      status: "ok", accountId: "48", emailCount: 1,
      emails: [{ purpose: "auth", status: "suppressed", failure_details: { reason: "HardBounce" } }],
      blocks: [{ stream: "outbound", suppressed: 1 }],
    });
    expect(f.queries.run).toHaveBeenNthCalledWith(1, expect.objectContaining({ scope: "central", databaseId: SOURCE, params: [expected, 48, 48], tool: "mail_status" }));
    expect(f.queries.run).toHaveBeenNthCalledWith(2, expect.objectContaining({ scope: "central", params: [expected] }));
    expect(JSON.stringify(f.queries.run.mock.calls)).not.toContain("example.com");
    expect(JSON.stringify(res.body)).not.toContain("example.com");

    const other = await request(f.app).post("/api/mcp/customer-tools").send(call("mail_status", { email: "sara@example.com", accountId: "999" }));
    expect(other.body.result.isError).toBe(true);
  });

  it("customer mode: no blocks lookup when the account sent nothing to the address", async () => {
    contextRef.value = context({ allowedTools: ["mail_status"] });
    const f = mailFixture();
    f.queries.run.mockResolvedValue({ columns: ["status"], rows: [], rowCount: 0, truncated: false, maskedColumns: [], durationMs: 1 });
    const res = await request(f.app).post("/api/mcp/customer-tools").send(call("mail_status", { email: "someone@else.org" }));
    expect(res.body.result.structuredContent).toMatchObject({ emailCount: 0, blocks: null });
    expect(f.queries.run).toHaveBeenCalledTimes(1);
  });

  it("customer mode without a linked account, or a bad address, is refused before any query", async () => {
    contextRef.value = context({ allowedTools: ["mail_status"], clientGroup: null });
    const f = mailFixture();
    const unlinked = await request(f.app).post("/api/mcp/customer-tools").send(call("mail_status", { email: "sara@example.com" }));
    expect(unlinked.body.result.isError).toBe(true);
    contextRef.value = context({ allowedTools: ["mail_status"] });
    const bad = await request(f.app).post("/api/mcp/customer-tools").send(call("mail_status", { email: "not an email" }));
    expect(bad.body.result.isError).toBe(true);
    expect(f.queries.run).not.toHaveBeenCalled();
  });

  it("staff mode: any account or none, and always checks blocks", async () => {
    contextRef.value = staffContext({ allowedTools: [...ALL, "mail_status"] });
    const f = mailFixture();
    f.queries.run.mockResolvedValue({ columns: ["status"], rows: [], rowCount: 0, truncated: false, maskedColumns: [], durationMs: 1 });
    const list = (await request(f.app).post("/api/mcp/customer-tools").send({ jsonrpc: "2.0", id: 1, method: "tools/list" })).body.result.tools;
    expect(list.find((tool: { name: string }) => tool.name === "mail_status").inputSchema.properties).toHaveProperty("accountId");
    await request(f.app).post("/api/mcp/customer-tools").send(call("mail_status", { email: "sara@example.com" }));
    expect(f.queries.run).toHaveBeenNthCalledWith(1, expect.objectContaining({ params: [expect.any(String), null, null], accountId: null }));
    expect(f.queries.run).toHaveBeenCalledTimes(2);
    f.queries.run.mockClear();
    await request(f.app).post("/api/mcp/customer-tools").send(call("mail_status", { email: "sara@example.com", accountId: "6359" }));
    expect(f.queries.run).toHaveBeenNthCalledWith(1, expect.objectContaining({ params: [expect.any(String), 6359, 6359], accountId: "6359" }));
  });
});
