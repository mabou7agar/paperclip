import { beforeEach, describe, expect, it, vi } from "vitest";

const issues = vi.hoisted(() => ({ update: vi.fn(), addComment: vi.fn() }));
const activity = vi.hoisted(() => ({ logActivity: vi.fn() }));
const authorization = vi.hoisted(() => ({ decide: vi.fn() }));
const conversations = vi.hoisted(() => ({ supportGroupConversation: vi.fn() }));
const wakeups = vi.hoisted(() => ({ queueIssueAssignmentWakeup: vi.fn() }));
const plans = vi.hoisted(() => ({ record: vi.fn(), sendPaymentLink: vi.fn(), force: vi.fn() }));
vi.mock("../../customer-platform/plan-upgrades.js", () => ({
  planUpgradeRecordOf: plans.record,
  planUpgradeActions: () => ({ sendPaymentLink: plans.sendPaymentLink, force: plans.force }),
}));
vi.mock("../../issues.js", () => ({ issueService: () => issues }));
vi.mock("../../activity-log.js", () => activity);
vi.mock("../../authorization.js", () => ({ authorizationService: () => authorization }));
vi.mock("./publications.js", () => conversations);
vi.mock("../../issue-assignment-wakeup.js", () => wakeups);
vi.mock("../../customer-platform/customer-request-outcome.js", () => ({ CUSTOMER_REPLY_PREFIX: "Reply to customer:" }));
vi.mock("../../../middleware/logger.js", () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() } }));

const { applySupportAlertAction, applySupportGroupCommand, findSupportAlertRequest } = await import("./service.js");
const { HttpError } = await import("../../../errors.js");

/**
 * A database stand-in: selects return queued rows in order; update ... returning
 * returns queued rows from `returning`; every update's values are recorded.
 */
function fakeDb(selects: unknown[][], returning: unknown[][] = []) {
  const selectQueue = [...selects];
  const returningQueue = [...returning];
  const updates: Array<Record<string, unknown>> = [];
  const select = () => {
    const rows = selectQueue.shift() ?? [];
    const chain: Record<string, unknown> = {};
    for (const key of ["from", "where", "orderBy", "innerJoin"]) chain[key] = () => chain;
    chain.limit = async () => rows;
    chain.for = async () => rows;
    return chain;
  };
  const update = () => ({
    set: (values: Record<string, unknown>) => {
      updates.push(values);
      const done = Promise.resolve(undefined);
      return {
        where: () => Object.assign(done, { returning: async () => returningQueue.shift() ?? [] }),
      };
    },
  });
  const db: Record<string, unknown> = { select, update };
  db.transaction = async (fn: (tx: unknown) => Promise<unknown>) => fn(db);
  return { db: db as never, updates };
}

const endpoint = { id: "ep-wa", companyId: "co-1", connectionId: "conn-1", provider: "whatsapp" } as never;
function resource(metadata: Record<string, unknown> = {}, type = "group_chat") {
  return { id: "res-1", endpointId: "ep-wa", companyId: "co-1", type, label: "Support team", metadata, enabled: false } as never;
}
const CLIENT = { clientGroup: { academyName: "Test Academy", academyId: "48" } };
const MARKED = { supportGroup: { setByUserId: "staff-1", setAt: "2026-11-30T00:00:00.000Z" } };

beforeEach(() => {
  issues.update.mockReset().mockResolvedValue({ id: "req-1" });
  issues.addComment.mockReset().mockResolvedValue({ id: "comment-1" });
  activity.logActivity.mockReset().mockResolvedValue(undefined);
  authorization.decide.mockReset().mockResolvedValue({ allowed: true });
  conversations.supportGroupConversation.mockReset().mockResolvedValue({ id: "conv-1", endpointId: "ep-wa", issueId: "chat-task" });
  wakeups.queueIssueAssignmentWakeup.mockReset();
  plans.record.mockReset().mockResolvedValue(null);
  plans.sendPaymentLink.mockReset().mockResolvedValue("OSA-700: payment link sent to the customer.");
  plans.force.mockReset().mockResolvedValue("OSA-700: upgraded now.");
});

describe("/support command", () => {
  it("sets the group, enables it, clears every other support group of the company and audits it", async () => {
    const { db, updates } = fakeDb([[resource()]], [[{ id: "res-old" }]]);
    const reply = await applySupportGroupCommand(db, endpoint, resource(), { kind: "set" }, "staff-1");
    expect(reply).toBe("Done: this group is the support team group. New customer requests will be posted here.");
    // First update strips the marker from the company's other groups, second sets this one.
    expect(updates).toHaveLength(2);
    expect(updates[1]).toMatchObject({ enabled: true, metadata: { supportGroup: { setByUserId: "staff-1" } } });
    const actions = activity.logActivity.mock.calls.map((call) => call[1]);
    expect(actions).toEqual([
      expect.objectContaining({ action: "chat_support_group.cleared", details: expect.objectContaining({ resourceId: "res-old", reason: "moved" }) }),
      expect.objectContaining({ action: "chat_support_group.set", actorType: "user", actorId: "staff-1", details: expect.objectContaining({ resourceId: "res-1" }) }),
    ]);
  });

  it("says alerts wait for a conversation when the group has none yet", async () => {
    conversations.supportGroupConversation.mockResolvedValue(null);
    const { db } = fakeDb([[resource()]], [[]]);
    expect(await applySupportGroupCommand(db, endpoint, resource(), { kind: "set" }, "staff-1")).toContain("once this group has a conversation with me");
  });

  it("refuses a client group, and the conflict is re-checked under the lock", async () => {
    const { db, updates } = fakeDb([]);
    expect(await applySupportGroupCommand(db, endpoint, resource(CLIENT), { kind: "set" }, "staff-1")).toContain("client group, so it can't also be the support team group");
    expect(updates).toHaveLength(0);
    const raced = fakeDb([[resource(CLIENT)]]);
    expect(await applySupportGroupCommand(raced.db, endpoint, resource(), { kind: "set" }, "staff-1")).toContain("client group");
    expect(raced.updates).toHaveLength(0);
  });

  it("clears and shows", async () => {
    const cleared = fakeDb([]);
    expect(await applySupportGroupCommand(cleared.db, endpoint, resource(MARKED), { kind: "clear" }, "staff-1")).toContain("no longer the support team group");
    expect(cleared.updates).toHaveLength(1);
    expect(activity.logActivity).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: "chat_support_group.cleared" }));
    expect(await applySupportGroupCommand(fakeDb([]).db, endpoint, resource(), { kind: "clear" }, "staff-1")).toBe("This group is not the support team group.");
    expect(await applySupportGroupCommand(fakeDb([]).db, endpoint, resource(MARKED), { kind: "show" }, "staff-1")).toContain("already the support team group");
    expect(await applySupportGroupCommand(fakeDb([[{ label: "Ops" }]]).db, endpoint, resource(), { kind: "show" }, "staff-1"))
      .toContain('The support team group is "Ops".');
  });

  it("works in groups only and answers unknown arguments with usage", async () => {
    expect(await applySupportGroupCommand(fakeDb([]).db, endpoint, resource({}, "direct_message"), { kind: "set" }, "staff-1")).toContain("only be set in a group");
    expect(await applySupportGroupCommand(fakeDb([]).db, endpoint, resource(), { kind: "usage" }, "staff-1")).toContain("/support status");
  });
});

describe("reply to a support alert", () => {
  const REQUEST_ID = "6f9619ff-8b86-4011-b42d-00c04fc964ff";
  const request = (overrides: Record<string, unknown> = {}) => ({
    id: REQUEST_ID, companyId: "co-1", identifier: "OSA-700", status: "todo", projectId: "p-1", parentId: null,
    assigneeAgentId: "pm-agent", assigneeUserId: null, ...overrides,
  });
  const act = (text: string, selects: unknown[][]) =>
    applySupportAlertAction(fakeDb(selects).db, { companyId: "co-1", requestIssueId: REQUEST_ID, actorUserId: "staff-1", text });

  it("maps a quoted alert back to its request, only within the same group", async () => {
    const found = fakeDb([[{ idempotencyKey: `support-alert:${REQUEST_ID}` }]]);
    expect(await findSupportAlertRequest(found.db, { endpoint, resource: resource(MARKED), quotedProviderMessageId: "3EB0ABC" })).toEqual({ requestIssueId: REQUEST_ID });
    expect(await findSupportAlertRequest(fakeDb([[]]).db, { endpoint, resource: resource(MARKED), quotedProviderMessageId: "3EB0ABC" })).toBeNull();
    // Not the support group, or not a reply: no lookup at all.
    expect(await findSupportAlertRequest(fakeDb([[{ idempotencyKey: `support-alert:${REQUEST_ID}` }]]).db, { endpoint, resource: resource(), quotedProviderMessageId: "3EB0ABC" })).toBeNull();
    expect(await findSupportAlertRequest(fakeDb([[{ idempotencyKey: `support-alert:${REQUEST_ID}` }]]).db, { endpoint, resource: resource(MARKED), quotedProviderMessageId: null })).toBeNull();
  });

  it("1 assigns the request to the staff member and clears the agent", async () => {
    expect(await act("1", [[request()], [{ name: "Mona" }]])).toBe("OSA-700 is now assigned to Mona.");
    expect(issues.update).toHaveBeenCalledWith(REQUEST_ID, { assigneeUserId: "staff-1", assigneeAgentId: null, actorUserId: "staff-1", companyGuard: "co-1" });
    expect(issues.addComment).not.toHaveBeenCalled();
    expect(authorization.decide).toHaveBeenCalledWith(expect.objectContaining({
      actor: expect.objectContaining({ type: "board", userId: "staff-1" }), action: "issue:mutate",
    }));
    expect(activity.logActivity).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: "chat_support_group.action", details: { action: "take", source: "support_group" } }));
    expect(wakeups.queueIssueAssignmentWakeup).not.toHaveBeenCalled();
  });

  it("2 <text> writes the customer reply as the staff member, then closes through the normal update", async () => {
    expect(await act("2 تم الإصلاح، جرّب الآن", [[request()]])).toContain("OSA-700 is closed (done). Your reply");
    expect(issues.addComment).toHaveBeenCalledWith(REQUEST_ID, "Reply to customer: تم الإصلاح، جرّب الآن", { userId: "staff-1" });
    expect(issues.update).toHaveBeenCalledWith(REQUEST_ID, { status: "done", actorUserId: "staff-1", companyGuard: "co-1" });
    expect(issues.addComment.mock.invocationCallOrder[0]).toBeLessThan(issues.update.mock.invocationCallOrder[0]!);
    expect(wakeups.queueIssueAssignmentWakeup).not.toHaveBeenCalled();
  });

  it("3 closes as done with no reply comment", async () => {
    expect(await act("3", [[request({ status: "backlog" })]])).toContain("standard update");
    expect(issues.addComment).not.toHaveBeenCalled();
    expect(issues.update).toHaveBeenCalledWith(REQUEST_ID, { status: "done", actorUserId: "staff-1", companyGuard: "co-1" });
  });

  it("refuses an unknown number, 2 without text, a closed request, a missing request and a member without authority", async () => {
    expect(await act("7", [[request()]])).toContain("Not understood");
    expect(await act("2", [[request()]])).toContain("Add the reply after 2");
    expect(await act("3", [[request({ status: "done" })]])).toBe("OSA-700 is already closed (done).");
    expect(await act("1", [[request({ status: "cancelled" })]])).toBe("OSA-700 is already closed (cancelled).");
    expect(await act("1", [[]])).toBe("That request could not be found.");
    authorization.decide.mockResolvedValueOnce({ allowed: false });
    expect(await act("3", [[request()]])).toBe("You can't change OSA-700.");
    expect(issues.update).not.toHaveBeenCalled();
    expect(issues.addComment).not.toHaveBeenCalled();
    expect(activity.logActivity).not.toHaveBeenCalled();
  });

  it("answers a refused update in the group instead of failing the delivery", async () => {
    issues.update.mockRejectedValueOnce(new HttpError(422, "Feature requests need the owner's approval"));
    expect(await act("3", [[request()]])).toBe("OSA-700 could not be updated: Feature requests need the owner's approval");
    issues.update.mockRejectedValueOnce(new Error("connection reset"));
    expect(await act("3", [[request()]])).toBe("OSA-700 could not be updated. Try again, or change it in Paperclip.");
  });
});

describe("plan upgrade actions on an alert", () => {
  const REQUEST_ID = "6f9619ff-8b86-4011-b42d-00c04fc964ff";
  const request = (overrides: Record<string, unknown> = {}) => ({
    id: REQUEST_ID, companyId: "co-1", identifier: "OSA-700", status: "todo", projectId: "p-1", parentId: null,
    assigneeAgentId: null, assigneeUserId: null, originId: "chat_conversation:conv-1", ...overrides,
  });
  const sender = { principalId: "pr-1", provider: "whatsapp", externalId: "966500000001" };
  const act = (text: string, selects: unknown[][]) =>
    applySupportAlertAction(fakeDb(selects).db, { companyId: "co-1", requestIssueId: REQUEST_ID, actorUserId: "staff-1", text, sender, endpointSetup: { roleRouting: { memberRoles: {} } } });

  it("4 and 5 work only on plan upgrade requests", async () => {
    expect(await act("4", [[request()]])).toContain("4 and 5 work only on plan upgrade requests");
    expect(await act("5 bank transfer", [[request()]])).toContain("4 and 5 work only on plan upgrade requests");
    expect(await act("٥ cash", [[request()]])).toContain("4 and 5 work only on plan upgrade requests");
    expect(plans.sendPaymentLink).not.toHaveBeenCalled();
    expect(plans.force).not.toHaveBeenCalled();
    expect(issues.update).not.toHaveBeenCalled();
  });

  it("4 sends the payment link through the plan service and never closes the request itself", async () => {
    plans.record.mockResolvedValue({ requestIssueId: REQUEST_ID });
    expect(await act("@bot 4", [[request()]])).toBe("OSA-700: payment link sent to the customer.");
    expect(plans.sendPaymentLink).toHaveBeenCalledWith(expect.objectContaining({ actorUserId: "staff-1", sender, issue: expect.objectContaining({ id: REQUEST_ID }) }));
    expect(issues.update).not.toHaveBeenCalled();
    expect(activity.logActivity).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ details: { action: "payment_link", source: "support_group" } }));
  });

  it("5 <text> passes the staff member's words to the force path (role checked there); 5 alone asks for a reason", async () => {
    plans.record.mockResolvedValue({ requestIssueId: REQUEST_ID });
    expect(await act("5 تحويل بنكي مرجع 123", [[request()]])).toBe("OSA-700: upgraded now.");
    expect(plans.force).toHaveBeenCalledWith(expect.objectContaining({ endpointSetup: { roleRouting: { memberRoles: {} } } }), "تحويل بنكي مرجع 123");
    expect(await act("5", [[request()]])).toContain("Add the reason or payment details after 5");
    expect(await act("9", [[request()]])).toContain("5 <reason / payment info> = upgrade now");
  });

  it("keeps the closed and authority checks for 4 and 5", async () => {
    plans.record.mockResolvedValue({ requestIssueId: REQUEST_ID });
    expect(await act("4", [[request({ status: "done" })]])).toBe("OSA-700 is already closed (done).");
    authorization.decide.mockResolvedValueOnce({ allowed: false });
    expect(await act("5 cash", [[request()]])).toBe("You can't change OSA-700.");
    expect(plans.force).not.toHaveBeenCalled();
  });
});
