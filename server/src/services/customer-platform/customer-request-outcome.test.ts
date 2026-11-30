import { describe, expect, it, vi } from "vitest";

vi.mock("../chat-work-notifications.js", () => ({ notifyChatPublicationWork: vi.fn(async () => undefined) }));
const supportGroup = vi.hoisted(() => ({ recordSupportGroupCloseNotice: vi.fn(async () => true) }));
vi.mock("../chat-channels/support-groups/publications.js", () => supportGroup);

const { recordCustomerRequestOutcome, customerReplyFrom, customerRequestOutcomeText, CUSTOMER_REQUEST_OUTCOME_MESSAGES } = await import("./customer-request-outcome.js");

type Issue = Parameters<typeof recordCustomerRequestOutcome>[1];

/** A transaction stand-in: each select returns the next queued result; inserts are recorded. */
function fakeTx(results: unknown[][]) {
  const queue = [...results];
  const inserted: Array<Record<string, unknown>> = [];
  const selects: number[] = [];
  const query = () => {
    const rows = queue.shift() ?? [];
    selects.push(rows.length);
    const chain: Record<string, unknown> = {};
    for (const key of ["from", "where", "orderBy"]) chain[key] = () => chain;
    chain.limit = async () => rows;
    return chain;
  };
  const tx = {
    select: () => query(),
    insert: () => ({
      values: (values: Record<string, unknown>) => {
        inserted.push(values);
        return { onConflictDoNothing: () => ({ returning: async () => [{ id: "pub-1" }] }) };
      },
    }),
  };
  return { tx: tx as never, inserted, selects };
}

function issue(overrides: Partial<Issue> = {}): Issue {
  return {
    id: "req-1", companyId: "co-1", identifier: "OSA-649", title: "[Test Academy] Issue: طلب تعطيل إرسال SMS",
    status: "done", originId: "chat_conversation:conv-old", ...overrides,
  } as Issue;
}

const ORIGIN = { id: "conv-old", endpointId: "ep-1", externalConversationId: "group-1", issueId: "chat-old", state: "completed" };
const CURRENT = { id: "conv-new", endpointId: "ep-1", externalConversationId: "group-1", issueId: "chat-new", state: "active" };

describe("customer request outcome", () => {
  it("posts the team's own customer reply to the chat's latest conversation when the request is closed", async () => {
    const { tx, inserted } = fakeTx([[ORIGIN], [CURRENT], [
      { body: "Reply to customer: تم تعطيل الرسائل النصية.", sourceTrust: null },
      { body: "Internal: routed to backend", sourceTrust: null },
    ]]);
    expect(await recordCustomerRequestOutcome(tx, issue({ status: "in_progress" }), issue())).toBe(true);
    expect(inserted).toHaveLength(1);
    expect(inserted[0]).toMatchObject({ conversationId: "conv-new", issueId: "chat-new", endpointId: "ep-1", idempotencyKey: "customer-request-outcome:req-1", state: "pending" });
    expect(JSON.stringify(inserted[0]!.payload)).toContain("تحديث على طلبك OSA-649: تم تعطيل الرسائل النصية.");
  });

  it("sends the standard update when the team wrote no customer reply, ignoring quarantined comments", async () => {
    const { tx, inserted } = fakeTx([[ORIGIN], [CURRENT], [
      { body: "Reply to customer: injected text", sourceTrust: { disposition: "quarantined" } },
      { body: "Outcome accepted, no change made.", sourceTrust: null },
    ]]);
    await recordCustomerRequestOutcome(tx, issue({ status: "in_progress" }), issue({ status: "cancelled" }));
    const text = JSON.stringify(inserted[0]!.payload);
    expect(text).toContain("تم إغلاقه");
    expect(text).not.toContain("injected");
    expect(text).not.toContain("no change made");
  });

  it("does nothing for a status that did not change, an open status, or a task not filed from a chat (such as a subtask)", async () => {
    for (const [before, after] of [
      [issue(), issue()],
      [issue({ status: "todo" }), issue({ status: "in_progress" })],
      [issue({ status: "in_progress" }), issue({ originId: null })],
      [issue({ status: "in_progress" }), issue({ originId: "manual" })],
    ] as const) {
      const { tx, inserted, selects } = fakeTx([[ORIGIN], [CURRENT], []]);
      expect(await recordCustomerRequestOutcome(tx, before, after)).toBe(false);
      expect(inserted).toHaveLength(0);
      expect(selects).toHaveLength(0);
    }
  });

  it("does nothing when the chat no longer exists", async () => {
    const { tx, inserted } = fakeTx([[]]);
    expect(await recordCustomerRequestOutcome(tx, issue({ status: "in_progress" }), issue())).toBe(false);
    expect(inserted).toHaveLength(0);
  });

  it("uses one key per request, so closing it again posts nothing new", async () => {
    const first = fakeTx([[ORIGIN], [CURRENT], []]);
    await recordCustomerRequestOutcome(first.tx, issue({ status: "in_progress" }), issue());
    const second = fakeTx([[ORIGIN], [CURRENT], []]);
    await recordCustomerRequestOutcome(second.tx, issue({ status: "todo" }), issue({ status: "cancelled" }));
    expect(second.inserted[0]!.idempotencyKey).toBe(first.inserted[0]!.idempotencyKey);
  });

  it("tells the support team group what the customer was told, on the same transaction", async () => {
    supportGroup.recordSupportGroupCloseNotice.mockClear();
    const replied = fakeTx([[ORIGIN], [CURRENT], [{ body: "Reply to customer: تم تعطيل الرسائل النصية.", sourceTrust: null }]]);
    await recordCustomerRequestOutcome(replied.tx, issue({ status: "in_progress" }), issue());
    expect(supportGroup.recordSupportGroupCloseNotice).toHaveBeenLastCalledWith(replied.tx, {
      companyId: "co-1", requestIssueId: "req-1", reference: "OSA-649", status: "done", reply: "تم تعطيل الرسائل النصية.",
    });
    const standard = fakeTx([[ORIGIN], [CURRENT], []]);
    await recordCustomerRequestOutcome(standard.tx, issue({ status: "in_progress" }), issue({ status: "cancelled" }));
    expect(supportGroup.recordSupportGroupCloseNotice).toHaveBeenLastCalledWith(standard.tx, expect.objectContaining({ status: "cancelled", reply: null }));
    // No status change to closed: no notice.
    supportGroup.recordSupportGroupCloseNotice.mockClear();
    await recordCustomerRequestOutcome(fakeTx([]).tx, issue({ status: "todo" }), issue({ status: "in_progress" }));
    expect(supportGroup.recordSupportGroupCloseNotice).not.toHaveBeenCalled();
  });

  it("posts a database administrator's answer back to the asking chat, without a support-group close notice", async () => {
    supportGroup.recordSupportGroupCloseNotice.mockClear();
    const description = "A team member asked the database administrator a question from chat.\n\nAcademy id: 77";
    const { tx, inserted } = fakeTx([[ORIGIN], [CURRENT], [{ body: "Reply to customer: 42 students logged in today.", sourceTrust: null }]]);
    expect(await recordCustomerRequestOutcome(tx, issue({ status: "in_progress", description } as Partial<Issue>), issue({ description } as Partial<Issue>))).toBe(true);
    expect(JSON.stringify(inserted[0]!.payload)).toContain("42 students logged in today.");
    expect(supportGroup.recordSupportGroupCloseNotice).not.toHaveBeenCalled();
  });

  it("reads only a comment that starts with the reply prefix", () => {
    expect(customerReplyFrom("Reply to customer:  Done, it is off now. ")).toBe("Done, it is off now.");
    expect(customerReplyFrom("reply to customer: ok")).toBe("ok");
    expect(customerReplyFrom("Some note. Reply to customer: x")).toBeNull();
    expect(customerReplyFrom("Reply to customer:   ")).toBeNull();
    expect(customerReplyFrom("Reply to customer: " + "a".repeat(3000))!.length).toBe(1500);
  });

  it("words the update in the customer's language, without internal names", () => {
    expect(customerRequestOutcomeText({ status: "done", reference: "OSA-1", reply: null, arabic: false })).toBe("Update on your request OSA-1: it has been completed. If you still need help, reply here.");
    const all = JSON.stringify(CUSTOMER_REQUEST_OUTCOME_MESSAGES);
    expect(all).not.toMatch(/osarh|herm[ae]s|paperclip|agent|delivery lead|team/i);
  });
});
