import { beforeEach, describe, expect, it, vi } from "vitest";

const issues = vi.hoisted(() => ({ update: vi.fn(), addComment: vi.fn() }));
const activity = vi.hoisted(() => ({ logActivity: vi.fn(), publishActivity: vi.fn() }));
const notices = vi.hoisted(() => ({ recordSupportGroupNotice: vi.fn(), supportGroupConversation: vi.fn() }));
const origin = vi.hoisted(() => ({ requestOriginChatTarget: vi.fn() }));
vi.mock("../issues.js", () => ({ issueService: () => issues }));
vi.mock("../activity-log.js", () => activity);
vi.mock("../chat-work-notifications.js", () => ({ notifyChatPublicationWork: vi.fn(async () => undefined) }));
vi.mock("../chat-channels/support-groups/publications.js", () => notices);
vi.mock("./customer-request-outcome.js", () => ({ CUSTOMER_REPLY_PREFIX: "Reply to customer:", ...origin }));
vi.mock("../../middleware/logger.js", () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() } }));

const {
  PLAN_FORCE_FAILED, PLAN_FORCE_REQUESTED, PLAN_FORCED, PLAN_LINK_FAILED, PLAN_LINK_REQUESTED, PLAN_LINK_RESOLVED, PLAN_LINK_SENT, PLAN_UPGRADE_FILED,
  PLAN_LINK_ENDED, PLAN_LINK_ATTEMPT_FAILED, PLAN_QUOTE_UPDATED, PLAN_IN_PROGRESS, planLinkOutcome,
  PLAN_ACTION_MESSAGES, parseForcePayment, paymentLinkCustomerText, planActiveCustomerReply, planRequestId, planUpgradeActions, planUpgradeLinkWatcher, planUpgradeState,
} = await import("./plan-upgrades.js");
const { PlatformApiError, resolvePlatformProfile } = await import("./platform-api.js");
const { projectSafeChatPublication } = await import("../chat-publication-projection.js");

const REQUEST = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const NOW = new Date("2026-12-01T12:00:00Z");
const RECORD = {
  requestIssueId: REQUEST, accountId: "48", accountName: "Test Academy", conversationId: "conv-1", packageId: 7, pricePeriod: "yearly", origin: "customer",
  quote: { current: { title: { en: "Basic", ar: "أساسية" }, pricePeriod: "monthly", end: "2030-01-24" }, target: { title: { en: "Pro", ar: "احترافية" }, pricePeriod: "yearly" }, mode: "upgrade", amount: 900, vat: 135, total: 1035, currency: "SAR", start: "2026-12-01", end: "2030-01-24" },
};
const LINK_BODY = {
  status: "created", orderId: 991, url: "https://pay.example.com/plan-pay/AbCdEf0123456789xyz", amount: 900, vat: 135, total: 1035, currency: "SAR",
  expiresAt: "2026-12-03T12:00:00Z", packageTitle: { ar: "احترافية", en: "Pro" }, pricePeriod: "yearly", mode: "upgrade", start: "2026-12-01", end: "2030-01-24",
};
const FORCED_BODY = { status: "applied", orderId: 992, websitePackageId: 501, packageTitle: { ar: "احترافية", en: "Pro" }, pricePeriod: "yearly", start: "2026-12-01", end: "2030-01-24" };

const row = (action: string, details: Record<string, unknown>, at = "2026-12-01T10:00:00Z") => ({ action, details, createdAt: new Date(at) });
const filed = () => row(PLAN_UPGRADE_FILED, RECORD);
const sentLink = (requestId: string, overrides: Record<string, unknown> = {}) => row(PLAN_LINK_SENT, {
  requestId, orderId: "991", expiresAt: "2026-12-03T10:00:00.000Z", total: 1035, currency: "SAR", packageTitle: { en: "Pro", ar: "احترافية" },
  pricePeriod: "yearly", sentByUserId: "staff-1", accountId: "48", ...overrides,
});

/** Select chains resolve to queued rows (whatever the terminal call); inserts are recorded. */
function fakeDb(selects: unknown[][]) {
  const queue = [...selects];
  const inserted: Array<Record<string, unknown>> = [];
  const executed: unknown[] = [];
  const select = () => {
    const rows = queue.shift() ?? [];
    const chain: Record<string, unknown> = {};
    for (const key of ["from", "where", "orderBy", "innerJoin", "limit", "for"]) chain[key] = () => chain;
    chain.then = (resolve: (value: unknown) => unknown, reject?: (error: unknown) => unknown) => Promise.resolve(rows).then(resolve, reject);
    return chain;
  };
  const insert = () => ({
    values: (values: Record<string, unknown>) => {
      inserted.push(values);
      return { onConflictDoNothing: () => ({ returning: async () => [{ id: "pub-1" }] }) };
    },
  });
  const db: Record<string, unknown> = { select, insert, execute: async (query: unknown) => { executed.push(query); return []; } };
  db.transaction = async (fn: (tx: unknown) => Promise<unknown>) => fn(db);
  return { db: db as never, inserted, executed, remaining: () => queue.length };
}

function platform(responses: Array<{ status: number; body: unknown } | Error>, overrides: Record<string, unknown> = {}) {
  const profile = resolvePlatformProfile({
    settingsPath: "/api/internal/academies/{accountId}/self-service-settings",
    accountNoun: { en: "academy", ar: "الأكاديمية" },
    planChanges: { enabled: true },
    staffApproval: { enabled: true, roles: ["owner", "support"] },
    ...overrides,
  });
  const requests: Array<{ method: string; suffix: string; body: unknown }> = [];
  const planRequest = vi.fn(async (method: "GET" | "POST", _accountId: string, suffix: string, body?: unknown) => {
    requests.push({ method, suffix, body });
    const next = responses.shift();
    if (!next) throw new PlatformApiError("unavailable");
    if (next instanceof Error) throw next;
    if (next.status >= 400) {
      const error = new PlatformApiError((next.body as { error: never }).error, next.status);
      const quote = (next.body as { quote?: { mode: string; total: number } }).quote;
      if (quote) error.quote = quote;
      throw error;
    }
    return next.body;
  });
  return { platformApi: { client: vi.fn(async () => ({ profile, planRequest }) as never), profile: vi.fn(async () => profile) }, requests };
}

const ISSUE = { id: REQUEST, companyId: "co-1", identifier: "OSA-800", status: "todo", originId: "chat_conversation:conv-1", assigneeAgentId: null, assigneeUserId: null } as never;
const WA_SENDER = { principalId: "pr-1", provider: "whatsapp", externalId: "966500000001" };

beforeEach(() => {
  issues.update.mockReset().mockResolvedValue({});
  issues.addComment.mockReset().mockResolvedValue({});
  activity.logActivity.mockReset().mockResolvedValue(undefined);
  activity.publishActivity.mockReset();
  notices.recordSupportGroupNotice.mockReset().mockResolvedValue(true);
  origin.requestOriginChatTarget.mockReset().mockResolvedValue({ endpointId: "ep-1", conversationId: "conv-9", issueId: "chat-9" });
  notices.supportGroupConversation.mockReset().mockResolvedValue({ id: "conv-client", endpointId: "ep-wa", issueId: "chat-client" });
});

const logged = (action: string) => activity.logActivity.mock.calls.map((call) => call[1]).filter((entry) => entry.action === action);

describe("request ids", () => {
  it("are UUID-shaped and the same for the same attempt only", () => {
    const id = planRequestId(REQUEST, "link", 0);
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(planRequestId(REQUEST, "link", 0)).toBe(id);
    expect(planRequestId(REQUEST, "link", 1)).not.toBe(id);
    expect(planRequestId(REQUEST, "force", 0)).not.toBe(id);
  });
});

describe("payment details in a 5 reply", () => {
  it("reads a plainly stated method, reference and amount", () => {
    expect(parseForcePayment("bank transfer ref TX-5521 1,035.00 SAR")).toEqual({ method: "bank_transfer", reference: "TX-5521", amount: 1035, currency: "SAR" });
    expect(parseForcePayment("تحويل بنكي مرجع ٤٤٥٥ بمبلغ ١٠٣٥ ريال")).toEqual({ method: "bank_transfer", reference: "4455", amount: 1035, currency: "SAR" });
    expect(parseForcePayment("paid cash at the office")).toEqual({ method: "cash" });
    expect(parseForcePayment("دفع كاش")).toEqual({ method: "cash" });
    expect(parseForcePayment("waived by the owner")).toEqual({ method: "waived" });
    expect(parseForcePayment("مجاني بموافقة الإدارة")).toEqual({ method: "waived" });
  });

  it("leaves anything unclear out", () => {
    expect(parseForcePayment("customer is a partner")).toEqual({ method: "other" });
    expect(parseForcePayment("cash or bank transfer, not sure")).toEqual({ method: "other" });
    expect(parseForcePayment("paid 100 SAR and 200 SAR")).toEqual({ method: "other" });
    expect(parseForcePayment("ref owner approved")).toEqual({ method: "other" });
    expect(parseForcePayment("500 Sara said ok")).toEqual({ method: "other" });
    expect(parseForcePayment("free for a partner")).toEqual({ method: "other" });
  });
});

describe("customer messages", () => {
  it("carry the link unchanged through the chat projection, with the total and 48 hours", () => {
    const text = paymentLinkCustomerText({ reference: "OSA-800", url: LINK_BODY.url, packageTitle: LINK_BODY.packageTitle, pricePeriod: "yearly", total: 1035, currency: "SAR" });
    expect(text).toContain("1035.00 SAR");
    expect(text).toContain("48");
    const projected = JSON.stringify(projectSafeChatPublication({ classification: "external", source: "safe_milestone", text }));
    expect(projected).toContain(LINK_BODY.url);
    const active = planActiveCustomerReply({ packageTitle: LINK_BODY.packageTitle, pricePeriod: "yearly", end: "2030-01-24" });
    expect(active).toContain("Pro (yearly)");
    expect(active).toContain("2030-01-24");
    expect(`${text}${active}`).not.toMatch(/osarh|hermes|hermas|paperclip/i);
  });
});

describe("request state", () => {
  it("starts a new link attempt only after the previous one ended or was refused", () => {
    const first = planRequestId(REQUEST, "link", 0);
    expect(planUpgradeState([filed()], REQUEST, NOW).linkAttempt).toEqual({ requestId: first, attempt: 0, reuse: false });
    // Requested, outcome unknown: the same attempt again.
    const pending = [filed(), row(PLAN_LINK_REQUESTED, { requestId: first, attempt: 0 })];
    expect(planUpgradeState(pending, REQUEST, NOW).linkAttempt).toEqual({ requestId: first, attempt: 0, reuse: true });
    // Sent and still valid: live, nothing new.
    const live = planUpgradeState([...pending, sentLink(first)], REQUEST, NOW);
    expect(live.liveLink?.orderId).toBe("991");
    // Expired by time, resolved, or refused: a new attempt.
    expect(planUpgradeState([...pending, sentLink(first)], REQUEST, new Date("2026-12-04T00:00:00Z")).linkAttempt).toMatchObject({ attempt: 1, reuse: false });
    expect(planUpgradeState([...pending, sentLink(first), row(PLAN_LINK_RESOLVED, { orderId: "991", state: "expired" })], REQUEST, NOW).linkAttempt).toMatchObject({ attempt: 1, reuse: false });
    expect(planUpgradeState([...pending, row(PLAN_LINK_FAILED, { requestId: first, code: "payment_unavailable" })], REQUEST, NOW).linkAttempt).toEqual({ requestId: planRequestId(REQUEST, "link", 1), attempt: 1, reuse: false });
    expect(planUpgradeState([...pending, sentLink(first), row(PLAN_LINK_RESOLVED, { orderId: "991", state: "paid" })], REQUEST, NOW).paid).toBe(true);
  });

  it("re-sends an unanswered force with its stored reason, and starts over after a refusal", () => {
    const first = planRequestId(REQUEST, "force", 0);
    const requested = row(PLAN_FORCE_REQUESTED, { requestId: first, attempt: 0, reason: "bank transfer", payment: { method: "bank_transfer" } });
    expect(planUpgradeState([filed(), requested], REQUEST, NOW).forceAttempt).toEqual({ requestId: first, attempt: 0, reuse: true, reason: "bank transfer", payment: { method: "bank_transfer" } });
    expect(planUpgradeState([filed(), requested, row(PLAN_FORCE_FAILED, { requestId: first, code: "package_not_allowed" })], REQUEST, NOW).forceAttempt).toMatchObject({ attempt: 1, reuse: false });
    expect(planUpgradeState([filed(), requested, row(PLAN_FORCED, { requestId: first })], REQUEST, NOW).forced).not.toBeNull();
  });

  it("reads the stored record back, and ignores a malformed one", () => {
    expect(planUpgradeState([filed()], REQUEST, NOW).record).toMatchObject({ accountId: "48", packageId: 7, pricePeriod: "yearly", quote: { total: 1035 } });
    expect(planUpgradeState([row(PLAN_UPGRADE_FILED, { ...RECORD, accountId: "x" })], REQUEST, NOW).record).toBeNull();
  });
});

describe("4: payment link", () => {
  it("creates the link with the staff actor, posts it once to the customer's chat and moves the request to in progress", async () => {
    const { db, inserted } = fakeDb([[filed()], [{ name: "Sara" }]]);
    const { platformApi, requests } = platform([{ status: 201, body: LINK_BODY }]);
    const reply = await planUpgradeActions(db, { platformApi, now: () => NOW }).sendPaymentLink({ companyId: "co-1", issue: ISSUE, actorUserId: "staff-1", sender: WA_SENDER, endpointSetup: null });
    expect(requests[0]).toMatchObject({ method: "POST", suffix: "/plan-upgrade/payment-link", body: { requestId: planRequestId(REQUEST, "link", 0), packageId: 7, pricePeriod: "yearly", expectedMode: "upgrade", expectedTotal: 1035, actor: { kind: "staff", staffId: "staff-1", staffName: "Sara", phone: "966500000001" } } });
    expect(inserted).toHaveLength(1);
    expect(inserted[0]).toMatchObject({ conversationId: "conv-9", issueId: "chat-9", idempotencyKey: `plan-upgrade-link:${REQUEST}:991` });
    expect(JSON.stringify(inserted[0]!.payload)).toContain(LINK_BODY.url);
    const sent = logged(PLAN_LINK_SENT)[0];
    expect(sent.details).toMatchObject({ orderId: "991", sentByUserId: "staff-1", accountId: "48", published: true, delivery: "origin" });
    expect(JSON.stringify(sent.details)).not.toContain("plan-pay");
    expect(JSON.stringify(activity.logActivity.mock.calls)).not.toContain("966500000001");
    expect(issues.update).toHaveBeenCalledWith(REQUEST, expect.objectContaining({ status: "in_progress", assigneeUserId: "staff-1", assigneeAgentId: null }));
    expect(reply).toContain("1035.00 SAR");
    expect(reply).toContain("48 hours");
    expect(reply).not.toContain("plan-pay");
  });

  it("replays a link that never reached the customer and posts it now", async () => {
    const first = planRequestId(REQUEST, "link", 0);
    const { db, inserted } = fakeDb([[filed(), row(PLAN_LINK_REQUESTED, { requestId: first, attempt: 0 }), sentLink(first, { published: false })], [{ name: "Sara" }]]);
    const { platformApi, requests } = platform([{ status: 201, body: { ...LINK_BODY, status: "replayed" } }]);
    await planUpgradeActions(db, { platformApi, now: () => NOW }).sendPaymentLink({ companyId: "co-1", issue: ISSUE, actorUserId: "staff-1", sender: WA_SENDER, endpointSetup: null });
    expect(requests[0]!.body).toMatchObject({ requestId: first });
    expect(inserted).toHaveLength(1);
    expect(logged(PLAN_LINK_REQUESTED)).toHaveLength(0);
  });

  it("does not call again while a link is live", async () => {
    const first = planRequestId(REQUEST, "link", 0);
    const { db } = fakeDb([[filed(), row(PLAN_LINK_REQUESTED, { requestId: first, attempt: 0 }), sentLink(first)]]);
    const { platformApi, requests } = platform([]);
    const reply = await planUpgradeActions(db, { platformApi, now: () => NOW }).sendPaymentLink({ companyId: "co-1", issue: ISSUE, actorUserId: "staff-1", sender: WA_SENDER, endpointSetup: null });
    expect(requests).toHaveLength(0);
    expect(reply).toMatch(/already sent/);
  });

  it("refuses a sender without a number (Telegram, no linked WhatsApp)", async () => {
    const { db } = fakeDb([[filed()], []]);
    const { platformApi, requests } = platform([]);
    const reply = await planUpgradeActions(db, { platformApi, now: () => NOW }).sendPaymentLink({ companyId: "co-1", issue: ISSUE, actorUserId: "staff-1", sender: { principalId: "pr-t", provider: "telegram", externalId: "12345" }, endpointSetup: null });
    expect(reply).toBe(PLAN_ACTION_MESSAGES.noPhone);
    expect(requests).toHaveLength(0);
  });

  it("records a refused attempt so the next 4 is a new request, and keeps an unknown outcome for a replay", async () => {
    const { db } = fakeDb([[filed()], [{ name: "Sara" }]]);
    const { platformApi } = platform([{ status: 503, body: { error: "payment_unavailable" } }]);
    const reply = await planUpgradeActions(db, { platformApi, now: () => NOW }).sendPaymentLink({ companyId: "co-1", issue: ISSUE, actorUserId: "staff-1", sender: WA_SENDER, endpointSetup: null });
    expect(reply).toMatch(/no payment link was sent/);
    expect(logged(PLAN_LINK_FAILED)).toHaveLength(1);
    activity.logActivity.mockClear();
    const timeout = fakeDb([[filed()], [{ name: "Sara" }]]);
    await planUpgradeActions(timeout.db, { platformApi: platform([new PlatformApiError("timeout")]).platformApi, now: () => NOW }).sendPaymentLink({ companyId: "co-1", issue: ISSUE, actorUserId: "staff-1", sender: WA_SENDER, endpointSetup: null });
    expect(logged(PLAN_LINK_FAILED)).toHaveLength(0);
  });
});

describe("5: force", () => {
  const approver = vi.fn();
  beforeEach(() => approver.mockReset().mockResolvedValue({ userId: "staff-1", name: "Sara", role: "support" }));

  it("refuses anyone without a staff-approval role, and everyone when staff approval is off", async () => {
    approver.mockResolvedValue(null);
    const { db } = fakeDb([[filed()]]);
    const { platformApi, requests } = platform([]);
    const reply = await planUpgradeActions(db, { platformApi, staff: approver, now: () => NOW }).force({ companyId: "co-1", issue: ISSUE, actorUserId: "staff-1", sender: WA_SENDER, endpointSetup: null }, "bank transfer");
    expect(reply).toBe(PLAN_ACTION_MESSAGES.notApprover);
    expect(requests).toHaveLength(0);
    approver.mockResolvedValue({ userId: "staff-1", name: "Sara", role: "owner" });
    const off = platform([], { staffApproval: { enabled: false, roles: ["owner"] } });
    const offReply = await planUpgradeActions(fakeDb([[filed()]]).db, { platformApi: off.platformApi, staff: approver, now: () => NOW }).force({ companyId: "co-1", issue: ISSUE, actorUserId: "staff-1", sender: WA_SENDER, endpointSetup: null }, "bank transfer");
    expect(offReply).toBe(PLAN_ACTION_MESSAGES.notApprover);
    expect(off.requests).toHaveLength(0);
  });

  it("checks chat roles from the channel's role routing, and the approver must be the sender", async () => {
    approver.mockResolvedValue({ userId: "someone-else", name: "X", role: "support" });
    const { db } = fakeDb([[filed()]]);
    const reply = await planUpgradeActions(db, { platformApi: platform([]).platformApi, staff: approver, now: () => NOW })
      .force({ companyId: "co-1", issue: ISSUE, actorUserId: "staff-1", sender: WA_SENDER, endpointSetup: { roleRouting: { memberRoles: { "staff-1": "support" } } } }, "cash");
    expect(reply).toBe(PLAN_ACTION_MESSAGES.notApprover);
    expect(approver).toHaveBeenCalledWith(expect.objectContaining({ principalId: "pr-1", roles: ["owner", "support"], chatRoles: { "staff-1": "support" } }));
  });

  it("applies the upgrade with the reason and parsed payment, then closes with the customer reply", async () => {
    const { db } = fakeDb([[filed()], [{ name: "Sara" }]]);
    const { platformApi, requests } = platform([{ status: 201, body: FORCED_BODY }]);
    const reply = await planUpgradeActions(db, { platformApi, staff: approver, now: () => NOW })
      .force({ companyId: "co-1", issue: ISSUE, actorUserId: "staff-1", sender: WA_SENDER, endpointSetup: null }, "bank transfer ref TX9 1035 SAR call me on 0501234567");
    expect(requests[0]).toMatchObject({ suffix: "/plan-upgrade/force", body: { requestId: planRequestId(REQUEST, "force", 0), packageId: 7, pricePeriod: "yearly", expectedMode: "upgrade", expectedTotal: 1035, payment: { method: "bank_transfer", reference: "TX9", amount: 1035, currency: "SAR" } } });
    const body = requests[0]!.body as { reason: string };
    expect(body.reason).toContain("bank transfer");
    expect(body.reason).not.toContain("0501234567");
    expect(issues.addComment).toHaveBeenCalledWith(REQUEST, expect.stringMatching(/^Reply to customer: .*Pro \(yearly\)/), { userId: "staff-1" });
    expect(issues.update).toHaveBeenCalledWith(REQUEST, expect.objectContaining({ status: "done", actorUserId: "staff-1" }));
    expect(logged(PLAN_FORCED)).toHaveLength(1);
    expect(reply).toMatch(/upgraded now to Pro \(yearly\)/);
    expect(reply).toMatch(/bank transfer, ref TX9, 1035.00 SAR/);
  });

  it("says an unconfirmed force may have applied, and keeps the attempt for a safe re-check", async () => {
    const { db } = fakeDb([[filed()], [{ name: "Sara" }]]);
    const reply = await planUpgradeActions(db, { platformApi: platform([new PlatformApiError("timeout")]).platformApi, staff: approver, now: () => NOW })
      .force({ companyId: "co-1", issue: ISSUE, actorUserId: "staff-1", sender: WA_SENDER, endpointSetup: null }, "cash at office");
    expect(reply).toMatch(/could not be confirmed/);
    expect(reply).not.toMatch(/was not upgraded/);
    expect(logged(PLAN_FORCE_FAILED)).toHaveLength(0);
    expect(issues.update).not.toHaveBeenCalled();
  });

  it("retries an unanswered force with the same requestId and stored reason", async () => {
    const first = planRequestId(REQUEST, "force", 0);
    const { db } = fakeDb([[filed(), row(PLAN_FORCE_REQUESTED, { requestId: first, attempt: 0, reason: "cash at office", payment: { method: "cash" } })], [{ name: "Sara" }]]);
    const { platformApi, requests } = platform([{ status: 201, body: { ...FORCED_BODY, status: "replayed" } }]);
    await planUpgradeActions(db, { platformApi, staff: approver, now: () => NOW })
      .force({ companyId: "co-1", issue: ISSUE, actorUserId: "staff-1", sender: WA_SENDER, endpointSetup: null }, "different words now");
    expect(requests[0]!.body).toMatchObject({ requestId: first, reason: "cash at office", payment: { method: "cash" } });
    expect(logged(PLAN_FORCE_REQUESTED)).toHaveLength(0);
  });
});

describe("link outcomes", () => {
  const expires = "2026-12-03T10:00:00.000Z";
  it("treat only paid and needs_review as final, and re-check the rest until expiry plus grace", () => {
    expect(planLinkOutcome("paid", expires, new Date("2026-12-10T00:00:00Z"))).toEqual({ kind: "paid" });
    expect(planLinkOutcome("needs_review", expires, NOW)).toEqual({ kind: "needs_review" });
    expect(planLinkOutcome("failed", expires, NOW)).toEqual({ kind: "attempt_failed" });
    expect(planLinkOutcome("expired", expires, NOW)).toEqual({ kind: "wait" });
    expect(planLinkOutcome("cancelled", expires, new Date("2026-12-03T11:59:00Z"))).toEqual({ kind: "wait" });
    expect(planLinkOutcome("pending", expires, new Date("2026-12-03T12:01:00Z"))).toEqual({ kind: "ended", lastState: "pending" });
    expect(planLinkOutcome("failed", expires, new Date("2026-12-03T12:01:00Z"))).toEqual({ kind: "ended", lastState: "failed" });
  });
});

describe("paid-link watcher", () => {
  const candidateRow = { companyId: "co-1", entityId: REQUEST, details: sentLink(planRequestId(REQUEST, "link", 0)).details };
  const order = (state: string) => ({ status: 200, body: { orderId: 991, state, packageTitle: { ar: "احترافية", en: "Pro" }, pricePeriod: "yearly", end: "2030-01-24" } });
  const openIssue = [{ ...(ISSUE as object), status: "in_progress" }];
  // Selects: candidates (sent, resolved); apply (recorded rows for the request, the request row).
  const sweep = (selects: unknown[][], state: string, now = NOW) =>
    planUpgradeLinkWatcher(fakeDb(selects).db, { platformApi: platform([order(state)]).platformApi, now: () => now }).sweep();

  it("closes a paid request once, as the member who sent the link, and tells the group", async () => {
    const { db, executed } = fakeDb([[candidateRow], [], [filed()], openIssue]);
    const result = await planUpgradeLinkWatcher(db, { platformApi: platform([order("paid")]).platformApi, now: () => NOW }).sweep();
    expect(result).toMatchObject({ examined: 1, paid: 1 });
    expect(executed).toHaveLength(1);
    expect(issues.addComment).toHaveBeenCalledWith(REQUEST, expect.stringMatching(/^Reply to customer: /), { userId: "staff-1" }, {}, expect.anything());
    expect(issues.update).toHaveBeenCalledWith(REQUEST, expect.objectContaining({ status: "done", actorUserId: "staff-1" }), expect.anything(), expect.any(Array));
    expect(logged(PLAN_LINK_RESOLVED)[0].details).toMatchObject({ orderId: "991", state: "paid" });
    expect(notices.recordSupportGroupNotice).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ idempotencyKey: "plan-upgrade-paid:991" }));
  });

  it("does nothing when another sweep already recorded the outcome", async () => {
    const result = await sweep([[candidateRow], [], [filed(), row(PLAN_LINK_RESOLVED, { orderId: "991", state: "paid" })]], "paid");
    expect(result.paid).toBe(0);
    expect(issues.update).not.toHaveBeenCalled();
    expect(notices.recordSupportGroupNotice).not.toHaveBeenCalled();
  });

  it("skips links with a final outcome, and waits on pending, expired or cancelled links until expiry plus grace", async () => {
    const done = fakeDb([[candidateRow], [{ details: { orderId: "991" } }]]);
    expect((await planUpgradeLinkWatcher(done.db, { platformApi: platform([]).platformApi, now: () => NOW }).sweep()).examined).toBe(0);
    for (const state of ["pending", "expired", "cancelled"])
      expect(await sweep([[candidateRow], []], state)).toMatchObject({ pending: 1, ended: 0 });
    expect(logged(PLAN_LINK_RESOLVED)).toHaveLength(0);
    expect(notices.recordSupportGroupNotice).not.toHaveBeenCalled();
  });

  it("reports a declined attempt once while the link stays valid and watched", async () => {
    const result = await sweep([[candidateRow], [], [filed()], openIssue], "failed");
    expect(result.attemptFailed).toBe(1);
    expect(logged(PLAN_LINK_RESOLVED)).toHaveLength(0);
    expect(logged(PLAN_LINK_ATTEMPT_FAILED)).toHaveLength(1);
    const notice = notices.recordSupportGroupNotice.mock.calls[0]![1];
    expect(notice.text).toMatch(/last payment attempt for Pro \(yearly\) failed/);
    expect(notice.text).toMatch(/still valid until 2026-12-03 10:00 UTC/);
    expect(notice.text).not.toMatch(/reply 4/i);
    expect(issues.update).not.toHaveBeenCalled();
    notices.recordSupportGroupNotice.mockClear();
    const again = await sweep([[candidateRow], [], [filed(), row(PLAN_LINK_ATTEMPT_FAILED, { orderId: "991" })], openIssue], "failed");
    expect(again.attemptFailed).toBe(0);
    expect(notices.recordSupportGroupNotice).not.toHaveBeenCalled();
  });

  it("reports an unpaid link as ended after expiry plus grace, once, and keeps the request open", async () => {
    const late = new Date("2026-12-03T13:00:00Z");
    const result = await sweep([[candidateRow], [], [filed()], openIssue], "expired", late);
    expect(result.ended).toBe(1);
    expect(logged(PLAN_LINK_ENDED)[0].details).toMatchObject({ orderId: "991", lastState: "expired" });
    expect(logged(PLAN_LINK_RESOLVED)).toHaveLength(0);
    expect(issues.update).not.toHaveBeenCalled();
    expect(notices.recordSupportGroupNotice).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ idempotencyKey: "plan-upgrade-link-ended:991", text: expect.stringMatching(/expired without payment.*reply 4/) }));
    notices.recordSupportGroupNotice.mockClear();
    expect((await sweep([[candidateRow], [], [filed(), row(PLAN_LINK_ENDED, { orderId: "991" })], openIssue], "pending", late)).ended).toBe(0);
    expect(notices.recordSupportGroupNotice).not.toHaveBeenCalled();
  });

  it("still closes the request and tells the customer when a link reported as ended is paid late", async () => {
    const late = new Date("2026-12-04T09:00:00Z");
    const result = await sweep([[candidateRow], [], [filed(), row(PLAN_LINK_ENDED, { orderId: "991", lastState: "expired" })], openIssue], "paid", late);
    expect(result.paid).toBe(1);
    expect(issues.addComment).toHaveBeenCalledWith(REQUEST, expect.stringMatching(/^Reply to customer: /), { userId: "staff-1" }, {}, expect.anything());
    expect(issues.update).toHaveBeenCalledWith(REQUEST, expect.objectContaining({ status: "done" }), expect.anything(), expect.any(Array));
  });

  it("treats needs_review as final: group told payment was received but not applied, customer told nothing", async () => {
    const result = await sweep([[candidateRow], [], [filed()], openIssue], "needs_review");
    expect(result.needsReview).toBe(1);
    expect(logged(PLAN_LINK_RESOLVED)[0].details).toMatchObject({ state: "needs_review" });
    expect(issues.addComment).not.toHaveBeenCalled();
    expect(issues.update).not.toHaveBeenCalled();
    expect(notices.recordSupportGroupNotice).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ idempotencyKey: "plan-upgrade-review:991", text: expect.stringMatching(/payment received .* but NOT applied: needs review/) }));
  });

  it("checks every open link across sweeps when there are more than one batch", async () => {
    const rows = ["1", "2", "3"].map((orderId) => ({ companyId: "co-1", entityId: REQUEST, details: { ...candidateRow.details, orderId } }));
    const watcher = planUpgradeLinkWatcher(fakeDb([rows, [], rows, []]).db, { platformApi: platform([]).platformApi, now: () => NOW, batchSize: 2 });
    const first = (await watcher.candidates()).map((candidate) => candidate.link.orderId);
    const second = (await watcher.candidates()).map((candidate) => candidate.link.orderId);
    expect(new Set([...first, ...second])).toEqual(new Set(["1", "2", "3"]));
  });

  it("only notifies the group when a link is paid after the request was closed (also after expiry)", async () => {
    await sweep([[candidateRow], [], [filed()], [{ ...(ISSUE as object), status: "cancelled" }]], "paid", new Date("2026-12-04T09:00:00Z"));
    expect(issues.addComment).not.toHaveBeenCalled();
    expect(issues.update).not.toHaveBeenCalled();
    expect(notices.recordSupportGroupNotice).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ text: expect.stringMatching(/after the request was closed/) }));
  });
});

describe("quote changes and stuck requests", () => {
  const input = { companyId: "co-1", issue: ISSUE, actorUserId: "staff-1", sender: WA_SENDER, endpointSetup: null };

  it("reports a changed quote with the new mode and total, and expects it on the next attempt", async () => {
    const { db } = fakeDb([[filed()], [{ name: "Sara" }]]);
    const { platformApi } = platform([{ status: 409, body: { error: "quote_changed", quote: { mode: "renew", total: 1200 } } }]);
    const reply = await planUpgradeActions(db, { platformApi, now: () => NOW }).sendPaymentLink(input);
    expect(reply).toMatch(/changed \(now renewal, 1200.00 SAR incl. VAT\)/);
    expect(reply).toMatch(/Reply 4 again/);
    expect(logged(PLAN_QUOTE_UPDATED)[0].details).toMatchObject({ mode: "renew", total: 1200 });
    expect(logged(PLAN_LINK_FAILED)).toHaveLength(1);
    const first = planRequestId(REQUEST, "link", 0);
    const next = planUpgradeState([filed(), row(PLAN_LINK_REQUESTED, { requestId: first, attempt: 0 }), row(PLAN_LINK_FAILED, { requestId: first, code: "quote_changed" }), row(PLAN_QUOTE_UPDATED, { mode: "renew", total: 1200 })], REQUEST, NOW);
    expect(next.expected).toEqual({ mode: "renew", total: 1200 });
    expect(next.linkAttempt).toMatchObject({ attempt: 1, reuse: false });
  });

  it("stops retrying silently after repeated in-progress answers over ten minutes", async () => {
    const first = planRequestId(REQUEST, "link", 0);
    const earlier = [filed(), row(PLAN_LINK_REQUESTED, { requestId: first, attempt: 0 }),
      row(PLAN_IN_PROGRESS, { requestId: first }, "2026-12-01T11:45:00Z"), row(PLAN_IN_PROGRESS, { requestId: first }, "2026-12-01T11:50:00Z")];
    const stuck = fakeDb([earlier, [{ name: "Sara" }]]);
    const reply = await planUpgradeActions(stuck.db, { platformApi: platform([{ status: 409, body: { error: "request_in_progress" } }]).platformApi, now: () => NOW }).sendPaymentLink(input);
    expect(reply).toMatch(/outcome is unknown/);
    const fresh = fakeDb([earlier.slice(0, 3), [{ name: "Sara" }]]);
    const quiet = await planUpgradeActions(fresh.db, { platformApi: platform([{ status: 409, body: { error: "request_in_progress" } }]).platformApi, now: () => NOW }).sendPaymentLink(input);
    expect(quiet).toMatch(/could not be confirmed/);
  });

  it("treats request_failed as a refusal that allows a new attempt", async () => {
    const { db } = fakeDb([[filed()], [{ name: "Sara" }]]);
    await planUpgradeActions(db, { platformApi: platform([{ status: 409, body: { error: "request_failed" } }]).platformApi, now: () => NOW }).sendPaymentLink(input);
    expect(logged(PLAN_LINK_FAILED)[0].details).toMatchObject({ code: "request_failed" });
  });
});

describe("staff-filed requests", () => {
  const staffFiled = () => row(PLAN_UPGRADE_FILED, { ...RECORD, origin: "staff", conversationId: "staff-dm" });
  const input = { companyId: "co-1", issue: ISSUE, actorUserId: "staff-1", sender: WA_SENDER, endpointSetup: null };

  it("send the payment link to the account's client group, never the staff chat", async () => {
    const { db, inserted } = fakeDb([[staffFiled()], [{ name: "Sara" }], [{ id: "res-client", endpointId: "ep-wa" }]]);
    const reply = await planUpgradeActions(db, { platformApi: platform([{ status: 201, body: LINK_BODY }]).platformApi, now: () => NOW }).sendPaymentLink(input);
    expect(origin.requestOriginChatTarget).not.toHaveBeenCalled();
    expect(inserted[0]).toMatchObject({ conversationId: "conv-client", issueId: "chat-client" });
    expect(reply).toMatch(/sent to the customer's group/);
  });

  it("post the link in the support group for staff to forward when the account has no client group", async () => {
    const { db, inserted } = fakeDb([[staffFiled()], [{ name: "Sara" }], []]);
    const reply = await planUpgradeActions(db, { platformApi: platform([{ status: 201, body: LINK_BODY }]).platformApi, now: () => NOW }).sendPaymentLink(input);
    expect(inserted).toHaveLength(0);
    expect(notices.recordSupportGroupNotice).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ idempotencyKey: `plan-upgrade-link:${REQUEST}:991`, text: expect.stringMatching(/Send this payment link to the customer: https:\/\/pay\.example\.com/) }));
    expect(reply).toMatch(/posted above for you to send/);
  });

  it("tell the customer the plan is active in their client group, and the filing team member in their chat", async () => {
    const approver = vi.fn().mockResolvedValue({ userId: "staff-1", name: "Sara", role: "support" });
    const { db, inserted } = fakeDb([[staffFiled()], [{ name: "Sara" }], [{ id: "res-client", endpointId: "ep-wa" }]]);
    const reply = await planUpgradeActions(db, { platformApi: platform([{ status: 201, body: FORCED_BODY }]).platformApi, staff: approver, now: () => NOW }).force(input, "waived by owner");
    expect(inserted[0]).toMatchObject({ conversationId: "conv-client", idempotencyKey: `plan-upgrade-active:${REQUEST}` });
    expect(JSON.stringify(inserted[0]!.payload)).toContain("Pro (yearly)");
    expect(issues.addComment).toHaveBeenCalledWith(REQUEST, expect.stringMatching(/^Reply to customer: The new plan Pro \(yearly\) is active for Test Academy.*told in their group/), { userId: "staff-1" });
    expect(reply).toMatch(/told in their group/);
    expect(reply).toMatch(/amount 0 \(none stated\)/);
  });
});
