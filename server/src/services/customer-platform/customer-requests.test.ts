import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import type { SupportToolContext } from "./support-tools.js";

const issues = vi.hoisted(() => ({ create: vi.fn(), addComment: vi.fn() }));
const activity = vi.hoisted(() => ({ logActivity: vi.fn() }));
vi.mock("../issues.js", () => ({ issueService: () => issues }));
vi.mock("../activity-log.js", () => activity);
const supportGroup = vi.hoisted(() => ({ recordSupportGroupAlert: vi.fn() }));
vi.mock("../chat-channels/support-groups/publications.js", () => supportGroup);
const planRecords = vi.hoisted(() => ({ recordPlanUpgradeFiled: vi.fn() }));
vi.mock("./plan-upgrades.js", () => planRecords);

const { customerRequestService, customerRequestTitle, parseCustomerRequest, parseDatabaseAdminQuestion, CustomerRequestError, DATABASE_ADMIN_QUESTION_MARKER } = await import("./customer-requests.js");
const { resolvePlatformProfile } = await import("./platform-api.js");

function context(overrides: Partial<SupportToolContext> = {}): SupportToolContext {
  return {
    companyId: "co-1", agentId: "support-1", runId: "run-1",
    issue: { id: "conv-issue", identifier: "OSA-644", title: "t", projectId: "osarh-project", sourceTrust: null, executionPolicy: null },
    agent: { id: "support-1", name: "Customer Support", adapterType: "claude_local", adapterConfig: {} },
    allowedTools: ["file_customer_request"], restricted: true,
    conversation: { id: "conv-1", endpointId: "ep-1", provider: "whatsapp", label: "Test Academy", isDirectMessage: false, endpointAssignedAgentId: "pm-1", endpointSetup: {}, sponsorUserId: "owner" },
    clientGroup: { academyName: "Test Academy", academyId: "48", introducedByUserId: "owner", introducedAt: "2026-11-28T00:00:00Z", source: "group_command" },
    wakeCommentId: "cm-1",
    ...overrides,
  };
}

function dbWithCount(n: number): Db {
  const chain = { from: () => chain, where: async () => [{ n }] };
  return { select: () => chain } as unknown as Db;
}

const sender = { Name: "Sara", "WhatsApp number": "+966500000000", "Provider ID": "whatsapp:966500000000" };

beforeEach(() => {
  issues.create.mockReset().mockImplementation(async (_companyId: string, input: Record<string, unknown>) => ({ id: "new-issue", identifier: "OSA-700", status: input.status, assigneeAgentId: input.assigneeAgentId }));
  issues.addComment.mockReset().mockResolvedValue({ id: "comment" });
  activity.logActivity.mockReset();
  supportGroup.recordSupportGroupAlert.mockReset().mockResolvedValue("posted");
  planRecords.recordPlanUpgradeFiled.mockReset().mockResolvedValue(undefined);
});

describe("file_customer_request", () => {
  it("creates the team's task in the conversation's project, assigned to the triage owner, with the customer's words quarantined", async () => {
    const heartbeat = { wakeup: vi.fn().mockResolvedValue(undefined) };
    const result = await customerRequestService(dbWithCount(0), { heartbeat }).file(context(), { kind: "issue", title: "SMS not sending", details: "رسائل SMS لا تصل للطلاب" }, sender, { en: "academy" });
    expect(result).toEqual({ reference: "OSA-700", issueId: "new-issue", replayed: false });
    const [companyId, input] = issues.create.mock.calls[0]!;
    expect(companyId).toBe("co-1");
    expect(input).toMatchObject({ title: "[Test Academy] Issue: SMS not sending", status: "todo", assigneeAgentId: "pm-1", projectId: "osarh-project", idempotencyKey: expect.stringMatching(/^customer-request:run-1:/) });
    expect(input.description).toContain("Academy id: 48");
    expect(input.description).toContain("Client academy: Test Academy");
    expect(input.description).toContain("Sender: Sara");
    expect(input.description).toContain("WhatsApp number: +966500000000");
    expect(input.description).toContain("From task: OSA-644");
    expect(input.description).not.toContain("رسائل");
    const [issueId, body, , options] = issues.addComment.mock.calls[0]!;
    expect(issueId).toBe("new-issue");
    expect(body).toContain("> رسائل SMS لا تصل للطلاب");
    expect(options).toMatchObject({ authorType: "system", sourceTrust: { preset: "low_trust_review", disposition: "quarantined", sourceIssueId: "conv-issue" } });
    expect(activity.logActivity).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: "customer_request.filed", entityId: "new-issue" }));
    expect(heartbeat.wakeup).toHaveBeenCalledWith("pm-1", expect.objectContaining({ reason: "issue_assigned" }));
  });

  it("keeps feature requests waiting for the owner and honours a configured assignee", async () => {
    const heartbeat = { wakeup: vi.fn() };
    await customerRequestService(dbWithCount(0), { heartbeat }).file(context({
      conversation: { ...context().conversation!, endpointSetup: { customerRequestAssigneeAgentId: "triage-1" } },
    }), { kind: "feature", title: "Bulk SMS", details: "Please add bulk SMS" }, sender);
    expect(issues.create.mock.calls[0]![1]).toMatchObject({ title: "[Test Academy] Feature request: Bulk SMS", status: "backlog", assigneeAgentId: "triage-1" });
    expect(issues.create.mock.calls[0]![1].description).toContain("waits for the owner's approval");
    // Without a company noun the task text says "account".
    expect(issues.create.mock.calls[0]![1].description).toContain("Client account: Test Academy");
    expect(issues.create.mock.calls[0]![1].description).toContain("Account id: 48");
    expect(heartbeat.wakeup).not.toHaveBeenCalled();
  });

  it("rate-limits a sender with the channel's customer limit", async () => {
    await expect(customerRequestService(dbWithCount(10)).file(context(), { kind: "issue", title: "Again", details: "x" }, sender))
      .rejects.toMatchObject({ code: "rate_limited" });
    expect(issues.create).not.toHaveBeenCalled();
  });

  it("refuses runs without a customer conversation and malformed input", async () => {
    await expect(customerRequestService(dbWithCount(0)).file(context({ conversation: null }), { kind: "issue", title: "Hello", details: "x" }, sender))
      .rejects.toBeInstanceOf(CustomerRequestError);
    expect(() => parseCustomerRequest({ kind: "bug", title: "x", details: "y" })).toThrow(CustomerRequestError);
    expect(() => parseCustomerRequest({ kind: "issue", title: "x", details: "y" })).toThrow(/title/);
    expect(customerRequestTitle({ kind: "feature", title: "Reports" }, null)).toBe("Feature request: Reports");
  });

  it("alerts the support team group once per new request, with the account and sender name but no phone number", async () => {
    await customerRequestService(dbWithCount(0)).file(context(), { kind: "issue", title: "SMS not sending", details: "رسائل SMS لا تصل" }, sender, { en: "academy" });
    expect(supportGroup.recordSupportGroupAlert).toHaveBeenCalledTimes(1);
    const [, alert] = supportGroup.recordSupportGroupAlert.mock.calls[0]!;
    expect(alert).toEqual({
      companyId: "co-1",
      requestIssueId: "new-issue",
      alert: {
        reference: "OSA-700", kind: "issue", title: "SMS not sending", details: "رسائل SMS لا تصل",
        accountNoun: "academy", account: { name: "Test Academy", id: "48" }, senderName: "Sara",
      },
    });
    expect(JSON.stringify(alert)).not.toContain("966500000000");
  });

  it("does not alert again on a replayed filing, and a failed alert never fails the filing", async () => {
    issues.create.mockImplementationOnce(async (_companyId: string, input: { onDeduplicated?: () => void }) => {
      input.onDeduplicated?.();
      return { id: "new-issue", identifier: "OSA-700" };
    });
    expect((await customerRequestService(dbWithCount(0)).file(context(), { kind: "issue", title: "Again", details: "x" }, sender)).replayed).toBe(true);
    expect(supportGroup.recordSupportGroupAlert).not.toHaveBeenCalled();

    supportGroup.recordSupportGroupAlert.mockRejectedValueOnce(new Error("database unavailable"));
    await expect(customerRequestService(dbWithCount(0)).file(context(), { kind: "issue", title: "SMS down", details: "x" }, sender)).resolves.toMatchObject({ reference: "OSA-700", replayed: false });
  });
});

describe("ask_database_admin (staff mode)", () => {
  const DBA = "55555555-5555-4555-8555-555555555555";
  const staffContext = (overrides: Partial<SupportToolContext> = {}) => context({
    mode: "staff",
    clientGroup: null,
    allowedTools: ["account_info", "ask_database_admin"],
    conversation: { id: "dm-1", endpointId: "ep-1", provider: "whatsapp", label: "Sara", isDirectMessage: true, endpointAssignedAgentId: "pm-1", endpointSetup: { roleRouting: { memberRoles: {}, routes: {}, databaseAdminAgentId: DBA } }, sponsorUserId: "owner" },
    ...overrides,
  });

  it("creates a task for the configured administrator, linked to this chat so the answer comes back here, and wakes it", async () => {
    const heartbeat = { wakeup: vi.fn().mockResolvedValue(undefined) };
    const result = await customerRequestService(dbWithCount(0), { heartbeat }).askDatabaseAdmin(staffContext(), { accountId: "77", question: "How many students logged in today?" }, sender, { en: "academy" });
    expect(result).toEqual({ reference: "OSA-700", issueId: "new-issue", replayed: false });
    const [companyId, input] = issues.create.mock.calls[0]!;
    expect(companyId).toBe("co-1");
    expect(input).toMatchObject({
      title: "Database question (academy 77): How many students logged in today?",
      status: "todo", assigneeAgentId: DBA, originId: "chat_conversation:dm-1", projectId: "osarh-project",
      idempotencyKey: expect.stringMatching(/^database-admin-question:run-1:/),
    });
    expect(input.description.startsWith(DATABASE_ADMIN_QUESTION_MARKER)).toBe(true);
    expect(input.description).toContain("Academy id: 77");
    expect(input.description).toContain("> How many students logged in today?");
    expect(input.description).toContain("Reply to customer:");
    expect(input.description).toContain("Asked by: Sara");
    expect(input.description).toContain("Conversation: direct chat (whatsapp)");
    // No phone number in the task, and the task is not quarantined: the administrator keeps its tools.
    expect(input.description).not.toContain("966500000000");
    expect(input).not.toHaveProperty("sourceTrust");
    expect(issues.addComment).not.toHaveBeenCalled();
    expect(supportGroup.recordSupportGroupAlert).not.toHaveBeenCalled();
    expect(activity.logActivity).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: "database_admin_question.asked", entityId: "new-issue" }));
    expect(heartbeat.wakeup).toHaveBeenCalledWith(DBA, expect.objectContaining({ reason: "issue_assigned" }));
  });

  it("refuses clearly when no administrator is set, and never creates a task", async () => {
    const unset = staffContext({ conversation: { ...staffContext().conversation!, endpointSetup: { roleRouting: { memberRoles: {}, routes: {} } } } });
    await expect(customerRequestService(dbWithCount(0)).askDatabaseAdmin(unset, { question: "Why is login slow?" }, sender)).rejects.toMatchObject({ code: "database_admin_not_set" });
    await expect(customerRequestService(dbWithCount(0)).askDatabaseAdmin(staffContext({ conversation: { ...staffContext().conversation!, endpointSetup: {} } }), { question: "Why is login slow?" }, sender))
      .rejects.toMatchObject({ code: "database_admin_not_set" });
    expect(issues.create).not.toHaveBeenCalled();
  });

  it("refuses outside staff mode (client groups, customer-sourced tasks) and malformed input", async () => {
    await expect(customerRequestService(dbWithCount(0)).askDatabaseAdmin(context({ conversation: staffContext().conversation }), { question: "Why is login slow?" }, sender)).rejects.toMatchObject({ code: "staff_only" });
    await expect(customerRequestService(dbWithCount(0)).askDatabaseAdmin(staffContext({ issue: { ...context().issue, sourceTrust: { preset: "low_trust_review" } } }), { question: "Why?" }, sender))
      .rejects.toMatchObject({ code: "staff_only" });
    expect(() => parseDatabaseAdminQuestion({ question: "ok", accountId: "77" })).toThrow(/at least 3/);
    expect(() => parseDatabaseAdminQuestion({ question: "Why is login slow?", accountId: "0" })).toThrow(/positive number/);
    expect(() => parseDatabaseAdminQuestion({ question: "Why is login slow?", sql: "SELECT 1" })).toThrow(/Only accountId and question/);
    expect(parseDatabaseAdminQuestion({ question: "  Why is login slow?  " })).toEqual({ accountId: null, question: "Why is login slow?" });
    expect(issues.create).not.toHaveBeenCalled();
  });
});

describe("plan upgrade requests", () => {
  const PLAN = {
    websiteId: 48, academyName: { ar: "أكاديمية الاختبار", en: "Test Academy" }, currency: "SAR",
    current: { packageId: 5, title: { ar: "أساسية", en: "Basic" }, pricePeriod: "monthly", start: "2023-10-09", end: "2030-01-24", isTrial: false },
    options: [{ packageId: 7, title: { ar: "احترافية", en: "Pro" }, pricePeriods: [
      { pricePeriod: "yearly", mode: "upgrade", amount: 900, vat: 135, total: 1035, start: "2026-12-01", end: "2030-01-24" },
    ] }],
  };
  function platformApi(body: unknown = PLAN) {
    const profile = resolvePlatformProfile({ settingsPath: "/api/a/{accountId}/settings", planChanges: { enabled: true } });
    const planRequest = vi.fn(async (_method: string, accountId: string) => ({ ...(body as object), websiteId: Number(accountId) }));
    return { api: { client: vi.fn(async () => ({ profile, planRequest }) as never) }, planRequest };
  }

  it("validates the chosen option and keeps the account out of customer-mode arguments", () => {
    expect(parseCustomerRequest({ kind: "plan_upgrade", packageId: 7, pricePeriod: "yearly", accountId: "999" })).toEqual({ kind: "plan_upgrade", title: "", details: "", packageId: 7, pricePeriod: "yearly" });
    expect(parseCustomerRequest({ kind: "plan_upgrade", packageId: "7", pricePeriod: "monthly", accountId: "77" }, "staff")).toMatchObject({ packageId: 7, accountId: "77" });
    expect(() => parseCustomerRequest({ kind: "plan_upgrade", pricePeriod: "yearly" })).toThrow(/packageId/);
    expect(() => parseCustomerRequest({ kind: "plan_upgrade", packageId: 7, pricePeriod: "weekly" })).toThrow(/pricePeriod/);
    expect(() => parseCustomerRequest({ kind: "plan_upgrade", packageId: 7, pricePeriod: "yearly", accountId: "x" }, "staff")).toThrow(/accountId/);
  });

  it("files an unassigned todo task with the live quote, records it and alerts with the plan details", async () => {
    const { api, planRequest } = platformApi();
    const heartbeat = { wakeup: vi.fn() };
    const result = await customerRequestService(dbWithCount(0), { heartbeat, platformApi: api }).file(context(), { kind: "plan_upgrade", packageId: 7, pricePeriod: "yearly", details: "نريد الباقة السنوية" }, sender, { en: "academy" });
    expect(planRequest).toHaveBeenCalledWith("GET", "48", "/plan");
    const [, input] = issues.create.mock.calls[0]!;
    expect(input).toMatchObject({ title: "[Test Academy] Plan upgrade: Pro (yearly)", status: "todo", originId: "chat_conversation:conv-1" });
    expect(input).not.toHaveProperty("assigneeAgentId");
    expect(input.description).toContain("Total: 1035.00 SAR including VAT");
    expect(input.description).toContain("Current plan: Basic (monthly), until 2030-01-24");
    expect(input.description).toContain("reply 4 to its alert");
    expect(planRecords.recordPlanUpgradeFiled).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      record: expect.objectContaining({ requestIssueId: "new-issue", origin: "customer", accountId: "48", packageId: 7, pricePeriod: "yearly", conversationId: "conv-1", quote: expect.objectContaining({ total: 1035, mode: "upgrade" }) }),
    }));
    const [, alert] = supportGroup.recordSupportGroupAlert.mock.calls[0]!;
    expect(alert.alert).toMatchObject({ kind: "plan_upgrade", plan: { total: 1035, target: { title: { en: "Pro" } } } });
    expect(result.plan).toMatchObject({ packageId: 7 });
    expect(heartbeat.wakeup).not.toHaveBeenCalled();
  });

  it("refuses an option the platform does not offer now, and an unlinked customer chat", async () => {
    const { api } = platformApi();
    await expect(customerRequestService(dbWithCount(0), { platformApi: api }).file(context(), { kind: "plan_upgrade", packageId: 7, pricePeriod: "monthly" }, sender))
      .rejects.toMatchObject({ code: "option_not_offered" });
    await expect(customerRequestService(dbWithCount(0), { platformApi: api }).file(context({ clientGroup: null }), { kind: "plan_upgrade", packageId: 7, pricePeriod: "yearly", accountId: "48" }, sender))
      .rejects.toMatchObject({ code: "account_required" });
    await expect(customerRequestService(dbWithCount(0)).file(context(), { kind: "plan_upgrade", packageId: 7, pricePeriod: "yearly" }, sender))
      .rejects.toMatchObject({ code: "plan_changes_unavailable" });
    expect(issues.create).not.toHaveBeenCalled();
  });

  it("in staff mode needs the accountId and names the account from the platform", async () => {
    const { api, planRequest } = platformApi();
    const staff = context({ mode: "staff", clientGroup: null });
    await expect(customerRequestService(dbWithCount(0), { platformApi: api }).file(staff, { kind: "plan_upgrade", packageId: 7, pricePeriod: "yearly" }, sender))
      .rejects.toMatchObject({ code: "account_required" });
    await customerRequestService(dbWithCount(0), { platformApi: api }).file(staff, { kind: "plan_upgrade", packageId: 7, pricePeriod: "yearly", accountId: "48" }, sender, { en: "academy" });
    expect(planRequest).toHaveBeenCalledWith("GET", "48", "/plan");
    expect(issues.create.mock.calls[0]![1].title).toBe("[Test Academy] Plan upgrade: Pro (yearly)");
    expect(planRecords.recordPlanUpgradeFiled).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ record: expect.objectContaining({ origin: "staff" }) }));
  });
});
