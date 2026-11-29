import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import type { SupportToolContext } from "./support-tools.js";
import type { WakeSender } from "./owner-verification.js";

const activity = vi.hoisted(() => ({ logActivity: vi.fn() }));
vi.mock("../activity-log.js", () => activity);

const { academyActionService, confirmationSentence, CONFIRMATION_TTL_MS } = await import("./academy-actions.js");
const { decideOwner, phonesMatch, senderPhoneDigits, singleSender, verifyAcademyOwner, OWNER_LOOKUP_SQL } = await import("./owner-verification.js");
const { osarhApiClient, osarhApiConnectionService, normalizeOsarhBaseUrl, OsarhApiError } = await import("./osarh-api.js");
type Store = import("./academy-actions.js").AcademyActionStore;
type Pending = import("./academy-actions.js").PendingAcademyAction;
type Confirmed = import("./academy-actions.js").ConfirmedAcademyAction;

const OWNER_PHONE = "966501234567";
const OTHER_PHONE = "966559876543";
const TOKEN = "svc-token-0123456789abcdef";
const CONFIRMATION = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

function context(overrides: Partial<SupportToolContext> = {}): SupportToolContext {
  return {
    companyId: "co-1", agentId: "support-1", runId: "run-1",
    issue: { id: "conv-issue", identifier: "OSA-644", title: "t", projectId: "p", sourceTrust: null, executionPolicy: null },
    agent: { id: "support-1", name: "Customer Support", adapterType: "claude_local", adapterConfig: {} },
    allowedTools: ["academy_info", "file_customer_request", "academy_action"], restricted: true,
    conversation: { id: "conv-1", endpointId: "ep-1", provider: "whatsapp", label: "Test Academy", isDirectMessage: false, endpointAssignedAgentId: "pm-1", endpointSetup: {}, sponsorUserId: "owner" },
    clientGroup: { academyName: "Test Academy", academyId: "48", introducedByUserId: "owner", introducedAt: "2026-11-28T00:00:00Z", source: "group_command" },
    wakeCommentId: "cm-1",
    wakeCommentIds: ["cm-1"],
    ...overrides,
  };
}

/** Inbound messages: comment id -> who sent it and when. */
const messages: Record<string, WakeSender> = {};
function message(commentId: string, principalId: string, externalId: string, at: string) {
  messages[commentId] = { commentId, principalId, provider: "whatsapp", externalId, commentCreatedAt: new Date(at) };
}

function memoryStore() {
  const pending = new Map<string, Pending>();
  const confirmed = new Map<string, Confirmed>();
  const audits: Array<{ action: string; entityId: string; details: Record<string, unknown> }> = [];
  const store: Store = {
    async savePending(_context, entry) { pending.set(entry.confirmationId, entry); audits.push({ action: "academy_action.requested", entityId: entry.confirmationId, details: { ...entry } }); },
    async findPending(_company, id) { return pending.get(id) ?? null; },
    async saveConfirmed(_context, entry) { confirmed.set(entry.confirmationId, entry); audits.push({ action: "academy_action.confirmed", entityId: entry.confirmationId, details: { ...entry } }); },
    async findConfirmed(_company, id) { return confirmed.get(id) ?? null; },
    async audit(_context, action, entityId, details) { audits.push({ action, entityId, details }); },
  };
  return { store, pending, confirmed, audits };
}

const SUPER_ADMIN_COLUMNS = ["id", "mobile", "status", "live", "mobile_verified"];

function fixture(options: { rows?: unknown[][]; current?: boolean; dataSource?: string | null } = {}) {
  let clock = new Date("2026-11-29T10:00:00Z");
  const memory = memoryStore();
  const rows = options.rows ?? [[7, "0501234567", 1, 1, 1]];
  const queries = { run: vi.fn(async () => ({ columns: SUPER_ADMIN_COLUMNS, rows, rowCount: rows.length, truncated: false, maskedColumns: [], durationMs: 1 })) };
  const client = {
    settings: vi.fn(async () => ({ websiteId: "48", settings: { sms: { value: options.current ?? true, available: true }, screenshot_detection: { value: false, available: true } } })),
    change: vi.fn(async (_academy: string, request: { setting: string; value: boolean }) => ({
      setting: request.setting, previous: !request.value, value: request.value, changed: true,
      sideEffects: request.setting === "sms" && !request.value ? [{ key: "login_by_mobile_active", from: true, to: false, note: "Mobile login was turned off with SMS." }] : [],
      auditId: 901,
    })),
  };
  const osarhApi = { client: vi.fn(async () => client) };
  const connections = { academyDataSourceId: vi.fn(async () => (options.dataSource === undefined ? "db-1" : options.dataSource)) };
  const service = academyActionService({} as Db, {
    connections: connections as never, queries: queries as never, osarhApi: osarhApi as never, store: memory.store,
    senders: async (ctx) => (ctx.wakeCommentIds ?? []).map((id) => messages[id]).filter((sender): sender is WakeSender => Boolean(sender)),
    now: () => clock,
    newId: () => CONFIRMATION,
  });
  return { service, queries, client, osarhApi, connections, memory, advance: (ms: number) => { clock = new Date(clock.getTime() + ms); } };
}

function woken(commentIds: string[]) {
  return context({ wakeCommentIds: commentIds, wakeCommentId: commentIds.at(-1) ?? null });
}

beforeEach(() => {
  for (const key of Object.keys(messages)) delete messages[key];
  // The owner asks, then replies; another member says yes in between.
  message("cm-ask", "pr-owner", OWNER_PHONE, "2026-11-29T09:59:00Z");
  message("cm-yes", "pr-owner", OWNER_PHONE, "2026-11-29T10:01:00Z");
  message("cm-other-yes", "pr-other", OTHER_PHONE, "2026-11-29T10:00:30Z");
  message("cm-lid", "pr-lid", "lid:123456789", "2026-11-29T09:59:00Z");
  activity.logActivity.mockReset();
});

describe("owner match", () => {
  it("matches the stored number in every format the platform keeps", () => {
    for (const stored of ["501234567", "0501234567", "966501234567", "+966501234567", "+966 50 123 4567", "00966501234567", "9660501234567", "050-123-4567"])
      expect(phonesMatch(OWNER_PHONE, stored)).toBe(true);
    for (const stored of ["0559876543", "501234568", "", null, "12345"]) expect(phonesMatch(OWNER_PHONE, stored)).toBe(false);
    // Other country codes generalise the same way.
    expect(phonesMatch("201001234567", "01001234567")).toBe(true);
    expect(phonesMatch("971501234567", "0501234567")).toBe(true);
    expect(phonesMatch("971501234567", "966501234567")).toBe(false);
  });

  it("requires exactly one active, verified super admin row", () => {
    expect(decideOwner(OWNER_PHONE, [{ id: 7, mobile: "0501234567", status: 1, live: 1, mobile_verified: 1 }])).toEqual({ owner: true, managerId: 7, phoneLast4: "4567" });
    expect(decideOwner(OWNER_PHONE, [])).toEqual({ owner: false, reason: "no_matching_manager" });
    expect(decideOwner(OWNER_PHONE, [{ id: 7, mobile: "0559876543", status: 1, live: 1, mobile_verified: 1 }])).toEqual({ owner: false, reason: "no_matching_manager" });
    expect(decideOwner(OWNER_PHONE, [
      { id: 7, mobile: "0501234567", status: 1, live: 1, mobile_verified: 1 },
      { id: 8, mobile: "966501234567", status: 1, live: 1, mobile_verified: 1 },
    ])).toEqual({ owner: false, reason: "ambiguous_match" });
    expect(decideOwner(OWNER_PHONE, [{ id: 7, mobile: "0501234567", status: 1, live: 1, mobile_verified: 0 }])).toEqual({ owner: false, reason: "manager_not_verified" });
    expect(decideOwner(OWNER_PHONE, [{ id: 7, mobile: "0501234567", status: 0, live: 1, mobile_verified: 1 }])).toEqual({ owner: false, reason: "manager_not_verified" });
    expect(decideOwner(OWNER_PHONE, [{ id: 7, mobile: "0501234567", status: 1, live: 0, mobile_verified: 1 }])).toEqual({ owner: false, reason: "manager_not_verified" });
    // One verified row plus an unverified duplicate is still exactly one owner.
    expect(decideOwner(OWNER_PHONE, [
      { id: 7, mobile: "0501234567", status: 1, live: 1, mobile_verified: 1 },
      { id: 9, mobile: "0501234567", status: 1, live: 0, mobile_verified: 1 },
    ])).toMatchObject({ owner: true, managerId: 7 });
  });

  it("never verifies a hidden-id (lid) sender or a non-WhatsApp principal, and never queries for one", async () => {
    expect(senderPhoneDigits({ provider: "whatsapp", externalId: "lid:123456789" })).toBeNull();
    expect(senderPhoneDigits({ provider: "telegram", externalId: OWNER_PHONE })).toBeNull();
    const queries = { run: vi.fn() };
    const check = await verifyAcademyOwner(queries as never, { companyId: "co-1", databaseId: "db-1", actor: { agentId: "a", runId: "r" }, academyId: "48", sender: { provider: "whatsapp", externalId: "lid:123456789" } });
    expect(check).toEqual({ owner: false, reason: "sender_has_no_number" });
    expect(queries.run).not.toHaveBeenCalled();
  });

  it("reads the academy's super admins with a fixed central query bound to the conversation's academy", async () => {
    const f = fixture();
    await f.service.run(woken(["cm-ask"]), { action: "request", setting: "sms", value: false });
    expect(f.queries.run).toHaveBeenCalledWith(expect.objectContaining({ scope: "central", sql: OWNER_LOOKUP_SQL, params: [48], academyId: "48", databaseId: "db-1", unmaskedColumns: ["mobile"] }));
  });

  it("needs every wake message to come from one person", () => {
    const all = Object.values(messages);
    expect(singleSender(all, { wakeCommentId: "cm-yes", wakeCommentIds: ["cm-other-yes", "cm-yes"] })).toBeNull();
    expect(singleSender(all, { wakeCommentId: "cm-yes", wakeCommentIds: ["cm-ask", "cm-yes"] })).toMatchObject({ principalId: "pr-owner", commentId: "cm-yes" });
    expect(singleSender(all, { wakeCommentId: "cm-board", wakeCommentIds: ["cm-board"] })).toBeNull();
  });
});

describe("request", () => {
  it("records a pending action and returns the exact question, with the mobile-login warning for SMS off", async () => {
    const f = fixture();
    const result = await f.service.run(woken(["cm-ask"]), { action: "request", setting: "sms", value: false });
    expect(result).toMatchObject({ status: "confirmation_required", confirmationId: CONFIRMATION, setting: "sms", value: false, currentValue: true });
    const sentence = (result as { confirmationSentence: { en: string; ar: string } }).confirmationSentence;
    expect(sentence.en).toContain("login by mobile number");
    expect(sentence.ar).toContain("الجوال");
    expect(f.memory.pending.get(CONFIRMATION)).toMatchObject({ conversationId: "conv-1", senderPrincipalId: "pr-owner", requestCommentId: "cm-ask", setting: "sms", value: false, managerId: 7, academyId: "48" });
    expect(Date.parse(f.memory.pending.get(CONFIRMATION)!.expiresAt) - Date.parse(f.memory.pending.get(CONFIRMATION)!.requestedAt)).toBe(CONFIRMATION_TTL_MS);
    expect(f.client.change).not.toHaveBeenCalled();
    expect(confirmationSentence("screenshot_detection", true, null).warning).toBeNull();
  });

  it("refuses a non-owner with an offer to file a request, and records no pending action", async () => {
    message("cm-member", "pr-other", OTHER_PHONE, "2026-11-29T09:59:30Z");
    const f = fixture();
    const result = await f.service.run(woken(["cm-member"]), { action: "request", setting: "sms", value: false });
    expect(result).toMatchObject({ status: "refused", code: "not_owner", offerFileRequest: true });
    expect(String((result as { message: string }).message)).toMatch(/file a request/);
    expect(f.memory.pending.size).toBe(0);
    expect(f.memory.audits).toEqual([expect.objectContaining({ action: "academy_action.refused", details: expect.objectContaining({ code: "no_matching_manager" }) })]);
  });

  it("refuses a lid sender, an unverified owner and an ambiguous match", async () => {
    expect(await fixture().service.run(woken(["cm-lid"]), { action: "request", setting: "sms", value: false })).toMatchObject({ status: "refused", code: "not_owner" });
    expect(await fixture({ rows: [[7, "0501234567", 1, 1, 0]] }).service.run(woken(["cm-ask"]), { action: "request", setting: "sms", value: false }))
      .toMatchObject({ status: "refused", code: "not_owner" });
    expect(await fixture({ rows: [[7, "0501234567", 1, 1, 1], [8, "+966501234567", 1, 1, 1]] }).service.run(woken(["cm-ask"]), { action: "request", setting: "sms", value: false }))
      .toMatchObject({ status: "refused", code: "not_owner" });
  });

  it("does not ask to confirm a change that would do nothing", async () => {
    const f = fixture({ current: false });
    expect(await f.service.run(woken(["cm-ask"]), { action: "request", setting: "sms", value: false })).toMatchObject({ status: "unchanged" });
    expect(f.memory.pending.size).toBe(0);
  });

  it("refuses unknown settings and malformed input", async () => {
    const f = fixture();
    await expect(f.service.run(woken(["cm-ask"]), { action: "request", setting: "single_login_active", value: false })).rejects.toMatchObject({ code: "unknown_setting" });
    await expect(f.service.run(woken(["cm-ask"]), { action: "request", setting: "sms", value: "off" })).rejects.toMatchObject({ code: "invalid_value" });
    await expect(f.service.run(woken(["cm-ask"]), { action: "delete" })).rejects.toMatchObject({ code: "invalid_action" });
  });
});

describe("confirm", () => {
  async function requested() {
    const f = fixture();
    await f.service.run(woken(["cm-ask"]), { action: "request", setting: "sms", value: false });
    f.advance(60_000);
    return f;
  }

  it("applies the change with requestId = confirmationId after the owner's own later reply, re-verifying the owner", async () => {
    const f = await requested();
    const result = await f.service.run(woken(["cm-yes"]), { action: "confirm", confirmationId: CONFIRMATION });
    expect(result).toMatchObject({ status: "done", replayed: false, setting: "sms", value: false, changed: true });
    expect(String((result as { message: string }).message)).toContain("Mobile login was turned off");
    expect(f.client.change).toHaveBeenCalledWith("48", {
      setting: "sms", value: false, requestId: CONFIRMATION,
      actor: { source: "paperclip-whatsapp", managerId: 7, phoneLast4: "4567" },
    });
    expect(f.queries.run).toHaveBeenCalledTimes(2);
  });

  it("is idempotent: a repeated confirm returns the first result without a second change", async () => {
    const f = await requested();
    const first = await f.service.run(woken(["cm-yes"]), { action: "confirm", confirmationId: CONFIRMATION });
    const again = await f.service.run(woken(["cm-yes"]), { action: "confirm", confirmationId: CONFIRMATION });
    expect(again).toMatchObject({ status: "done", replayed: true, auditId: (first as { auditId: number }).auditId });
    expect(f.client.change).toHaveBeenCalledTimes(1);
  });

  it("refuses another sender's yes, including one batched with the owner's message", async () => {
    const f = await requested();
    expect(await f.service.run(woken(["cm-other-yes"]), { action: "confirm", confirmationId: CONFIRMATION })).toMatchObject({ status: "refused", code: "other_sender" });
    expect(await f.service.run(woken(["cm-other-yes", "cm-yes"]), { action: "confirm", confirmationId: CONFIRMATION })).toMatchObject({ status: "refused", code: "other_sender" });
    expect(f.client.change).not.toHaveBeenCalled();
  });

  it("refuses a confirm in the same turn as the request (no reply from the owner yet)", async () => {
    const f = await requested();
    expect(await f.service.run(woken(["cm-ask"]), { action: "confirm", confirmationId: CONFIRMATION })).toMatchObject({ status: "refused", code: "no_reply_yet" });
    expect(f.client.change).not.toHaveBeenCalled();
  });

  it("refuses an expired confirmation", async () => {
    const f = await requested();
    f.advance(CONFIRMATION_TTL_MS);
    expect(await f.service.run(woken(["cm-yes"]), { action: "confirm", confirmationId: CONFIRMATION })).toMatchObject({ status: "refused", code: "expired" });
    expect(f.client.change).not.toHaveBeenCalled();
  });

  it("refuses a confirmation for a different setting or value, or from another conversation", async () => {
    const f = await requested();
    expect(await f.service.run(woken(["cm-yes"]), { action: "confirm", confirmationId: CONFIRMATION, setting: "screenshot_detection" })).toMatchObject({ code: "wrong_setting" });
    expect(await f.service.run(woken(["cm-yes"]), { action: "confirm", confirmationId: CONFIRMATION, setting: "sms", value: true })).toMatchObject({ code: "wrong_setting" });
    const elsewhere = { ...woken(["cm-yes"]), conversation: { ...context().conversation!, id: "conv-2" } };
    expect(await f.service.run(elsewhere, { action: "confirm", confirmationId: CONFIRMATION })).toMatchObject({ code: "unknown_confirmation" });
    expect(await f.service.run(woken(["cm-yes"]), { action: "confirm", confirmationId: "11111111-2222-4333-8444-555555555555" })).toMatchObject({ code: "unknown_confirmation" });
    expect(f.client.change).not.toHaveBeenCalled();
  });

  it("refuses when the owner no longer verifies at confirm time", async () => {
    const f = await requested();
    f.queries.run.mockResolvedValueOnce({ columns: SUPER_ADMIN_COLUMNS, rows: [[7, "0501234567", 1, 0, 1]], rowCount: 1, truncated: false, maskedColumns: [], durationMs: 1 });
    expect(await f.service.run(woken(["cm-yes"]), { action: "confirm", confirmationId: CONFIRMATION })).toMatchObject({ status: "refused", code: "not_owner" });
    expect(f.client.change).not.toHaveBeenCalled();
  });

  it("audits requests and confirms without any phone number", async () => {
    const f = await requested();
    await f.service.run(woken(["cm-yes"]), { action: "confirm", confirmationId: CONFIRMATION });
    await f.service.run(woken(["cm-other-yes"]), { action: "confirm", confirmationId: CONFIRMATION });
    const actions = f.memory.audits.map((entry) => entry.action);
    expect(actions).toEqual(expect.arrayContaining(["academy_action.requested", "academy_action.confirmed"]));
    const text = JSON.stringify(f.memory.audits);
    for (const phone of [OWNER_PHONE, OTHER_PHONE, "0501234567", "501234567"]) expect(text).not.toContain(phone);
  });
});

describe("list", () => {
  it("lets anyone in the client group read the academy's settings", async () => {
    message("cm-member", "pr-other", OTHER_PHONE, "2026-11-29T09:59:30Z");
    const f = fixture();
    const result = await f.service.run(woken(["cm-member"]), { action: "list" });
    expect(result).toMatchObject({ status: "ok", academyId: "48", settings: { sms: { value: true, available: true } } });
    expect(f.queries.run).not.toHaveBeenCalled();
    expect(f.client.settings).toHaveBeenCalledWith("48");
  });

  it("refuses when no academy is linked", async () => {
    await expect(fixture().service.run(context({ clientGroup: null }), { action: "list" })).rejects.toMatchObject({ code: "academy_not_linked" });
  });
});

describe("OSARH API connection", () => {
  it("sends the token only in the Authorization header and never in an error", async () => {
    const fetch = vi.fn(async () => ({ ok: false, status: 401, text: async () => JSON.stringify({ error: "unauthorized", message: `bad token ${TOKEN}` }) }));
    const client = osarhApiClient({ baseUrl: "https://osarh.example.com", token: TOKEN }, { fetch });
    const error = await client.settings("48").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(OsarhApiError);
    expect((error as Error).message).not.toContain(TOKEN);
    expect(fetch).toHaveBeenCalledWith("https://osarh.example.com/api/internal/academies/48/self-service-settings", expect.objectContaining({
      method: "GET", headers: expect.objectContaining({ authorization: `Bearer ${TOKEN}` }),
    }));
  });

  it("maps the contract errors and validates responses", async () => {
    const answer = (status: number, body: unknown) => vi.fn(async () => ({ ok: status < 300, status, text: async () => JSON.stringify(body) }));
    const change = { setting: "sms" as const, value: true, requestId: CONFIRMATION, actor: { source: "paperclip-whatsapp" as const, managerId: 7, phoneLast4: "4567" } };
    await expect(osarhApiClient({ baseUrl: "https://o.example", token: TOKEN }, { fetch: answer(422, { error: "missing_credentials", message: "x" }) }).change("48", change))
      .rejects.toMatchObject({ code: "missing_credentials" });
    await expect(osarhApiClient({ baseUrl: "https://o.example", token: TOKEN }, { fetch: answer(403, { error: "not_owner", message: "x" }) }).change("48", change))
      .rejects.toMatchObject({ code: "not_owner" });
    await expect(osarhApiClient({ baseUrl: "https://o.example", token: TOKEN }, { fetch: answer(200, { setting: "lesson_bottom_bar", value: true }) }).change("48", change))
      .rejects.toMatchObject({ code: "invalid_response" });
    const ok = await osarhApiClient({ baseUrl: "https://o.example", token: TOKEN }, {
      fetch: answer(200, { websiteId: 48, settings: { sms: { value: true, available: true }, single_login_active: { value: true, available: true } } }),
    }).settings("48");
    expect(ok.settings).toEqual({ sms: { value: true, available: true } });
  });

  it("never returns the saved token from the settings view", async () => {
    const row = { companyId: "co-1", baseUrl: "https://osarh.example.com", tokenSecretId: "sec-1", testAcademyId: "48", lastTestAt: null, lastTestStatus: null, lastTestMessage: null, updatedByUserId: "u", createdAt: new Date(), updatedAt: new Date() };
    const chain = { from: () => chain, where: async () => [row] };
    const db = { select: () => chain } as unknown as Db;
    const secrets = { active: vi.fn(async () => new Set(["sec-1"])), resolve: vi.fn(async () => TOKEN), store: vi.fn(), remove: vi.fn() };
    const view = await osarhApiConnectionService(db, { secrets: secrets as never }).view("co-1");
    expect(view).toMatchObject({ configured: true, baseUrl: "https://osarh.example.com", token: { saved: true }, testAcademyId: "48" });
    expect(JSON.stringify(view)).not.toContain(TOKEN);
    expect(secrets.resolve).not.toHaveBeenCalled();
  });

  it("accepts only https base URLs (http for a local host) without credentials", () => {
    expect(normalizeOsarhBaseUrl("https://osarh.example.com/")).toBe("https://osarh.example.com");
    expect(normalizeOsarhBaseUrl("http://localhost:8000")).toBe("http://localhost:8000");
    expect(() => normalizeOsarhBaseUrl("http://osarh.example.com")).toThrow(/https/);
    expect(() => normalizeOsarhBaseUrl("https://user:pass@osarh.example.com")).toThrow();
    expect(() => normalizeOsarhBaseUrl("https://osarh.example.com/?token=x")).toThrow();
  });
});
