import express, { type Request } from "express";
import type { Db } from "@paperclipai/db";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { errorHandler } from "../middleware/index.js";
import type { SupportToolContext } from "../services/osarh-db/support-tools.js";

const contextRef = vi.hoisted(() => ({ value: null as unknown }));
vi.mock("../services/osarh-db/support-tools.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/osarh-db/support-tools.js")>()),
  supportToolContext: async () => contextRef.value,
  wakeCommentSender: async () => ({ text: "hi", rows: { Name: "Sara", "WhatsApp number": "+966500000000", "Provider ID": "whatsapp:966500000000" } }),
}));

const { supportToolRoutes } = await import("./support-tools.js");

const COMPANY = "11111111-1111-4111-8111-111111111111";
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
  const connections = { get: vi.fn().mockResolvedValue({ staffAgentIds: [] }) };
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.actor = agentActor; next(); });
  app.use("/api", supportToolRoutes({} as Db, { connections: connections as never, queries: queries as never, customerRequests: customerRequests as never }));
  app.use(errorHandler);
  return { app, queries, customerRequests, connections };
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

  it("binds academy_info to the conversation's academy and ignores any academy in the arguments", async () => {
    const f = fixture();
    f.queries.run.mockResolvedValue({ columns: ["academy_status", "academy_deleted", "domain", "is_default", "domain_status"], rows: [[1, 0, "test.example.com", 1, 1]], rowCount: 1, truncated: false, maskedColumns: [], durationMs: 2 });
    const res = await request(f.app).post("/api/mcp/customer-tools").send(call("academy_info", { question: "status", academyId: "999" }));
    expect(res.body.result.structuredContent).toMatchObject({ question: "status", academyId: "48", academy: "active" });
    expect(f.queries.run).toHaveBeenCalledWith(expect.objectContaining({ academyId: "48", scope: "central", tool: "academy_info", question: "status" }));
    expect(f.queries.run.mock.calls.every(([input]) => input.academyId === "48")).toBe(true);
  });

  it("refuses academy_info when no academy is linked to the conversation", async () => {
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
    expect(res.body.result.structuredContent).toEqual({ reference: "OSA-700", kind: "feature", message: "Filed for the team. Share the reference with the customer." });
    expect(f.customerRequests.file).toHaveBeenCalledWith(contextRef.value, { kind: "feature", title: "Bulk SMS", details: "نريد إرسال رسائل جماعية" },
      { Name: "Sara", "WhatsApp number": "+966500000000", "Provider ID": "whatsapp:966500000000" });
  });
});

describe("staff database tools", () => {
  it("are hidden from a restricted agent even when listed", async () => {
    const f = fixture();
    f.connections.get.mockResolvedValue({ staffAgentIds: ["a-1"] });
    const res = await request(f.app).post("/api/mcp/database-tools").send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(res.body.result.tools).toEqual([]);
    const refused = await request(f.app).post("/api/mcp/database-tools").send(call("osarh_db_query", { academyId: "48", sql: "SELECT 1" }));
    expect(refused.body.result.isError).toBe(true);
    expect(f.queries.run).not.toHaveBeenCalled();
  });

  it("run guarded tenant queries for a listed staff agent in a staff task", async () => {
    const f = fixture();
    contextRef.value = context({ restricted: false, allowedTools: [], issue: { ...context().issue, sourceTrust: null } });
    f.connections.get.mockResolvedValue({ staffAgentIds: ["a-1"] });
    f.queries.run.mockResolvedValue({ columns: ["id"], rows: [[1]], rowCount: 1, truncated: false, maskedColumns: [], durationMs: 3 });
    const res = await request(f.app).post("/api/mcp/database-tools").send(call("osarh_db_query", { academyId: "48", sql: "SELECT id FROM users LIMIT 1" }));
    expect(res.body.result.structuredContent).toMatchObject({ columns: ["id"], rowCount: 1 });
    expect(f.queries.run).toHaveBeenCalledWith(expect.objectContaining({ academyId: "48", scope: "tenant", tool: "osarh_db_query" }));
  });
});
