import { describe, expect, it, vi } from "vitest";

vi.mock("../../chat-work-notifications.js", () => ({ notifyChatPublicationWork: vi.fn(async () => undefined) }));

const { recordSupportGroupAlert, recordSupportGroupCloseNotice, recordSupportGroupNotice, supportGroupTarget } = await import("./publications.js");

/** A connection stand-in: each select returns the next queued result; inserts are recorded. */
function fakeDb(results: unknown[][], options: { duplicate?: boolean } = {}) {
  const queue = [...results];
  const inserted: Array<Record<string, unknown>> = [];
  const query = () => {
    const rows = queue.shift() ?? [];
    const chain: Record<string, unknown> = {};
    for (const key of ["from", "where", "orderBy"]) chain[key] = () => chain;
    chain.limit = async () => rows;
    return chain;
  };
  const conn: Record<string, unknown> = {
    select: () => query(),
    insert: () => ({
      values: (values: Record<string, unknown>) => {
        inserted.push(values);
        return { onConflictDoNothing: () => ({ returning: async () => (options.duplicate ? [] : [{ id: "pub-1" }]) }) };
      },
    }),
  };
  conn.transaction = async (fn: (tx: unknown) => Promise<unknown>) => fn(conn);
  return { db: conn as never, inserted };
}

const RESOURCE = [{ id: "res-support", endpointId: "ep-wa" }];
const ENDPOINT = [{ id: "ep-wa" }];
const CONVERSATION = [{ id: "conv-support", endpointId: "ep-wa", issueId: "chat-task" }];

const alert = {
  reference: "OSA-700", kind: "issue" as const, title: "SMS not sending", details: "رسائل SMS لا تصل",
  accountNoun: "academy", account: { name: "Test Academy", id: "48" }, senderName: "Sara",
};

describe("support group alert", () => {
  it("posts the alert to the support group's latest conversation, keyed by the request", async () => {
    const { db, inserted } = fakeDb([RESOURCE, ENDPOINT, CONVERSATION]);
    expect(await recordSupportGroupAlert(db, { companyId: "co-1", requestIssueId: "req-1", alert })).toBe("posted");
    expect(inserted).toHaveLength(1);
    expect(inserted[0]).toMatchObject({
      companyId: "co-1", endpointId: "ep-wa", conversationId: "conv-support", issueId: "chat-task",
      idempotencyKey: "support-alert:req-1", state: "pending",
    });
    const payload = inserted[0]!.payload as { text: string };
    expect(payload.text).toContain("OSA-700");
    expect(payload.text).toContain("Reply to this message with: 1 = I'll take it");
  });

  it("reports a replayed alert as a duplicate", async () => {
    const { db } = fakeDb([RESOURCE, ENDPOINT, CONVERSATION], { duplicate: true });
    expect(await recordSupportGroupAlert(db, { companyId: "co-1", requestIssueId: "req-1", alert })).toBe("duplicate");
  });

  it("posts nothing when the company has no support group", async () => {
    const { db, inserted } = fakeDb([[]]);
    expect(await recordSupportGroupAlert(db, { companyId: "co-1", requestIssueId: "req-1", alert })).toBe("no_support_group");
    expect(inserted).toHaveLength(0);
  });

  it("skips (creating nothing) when the support group has no conversation yet", async () => {
    const { db, inserted } = fakeDb([RESOURCE, ENDPOINT, []]);
    expect(await recordSupportGroupAlert(db, { companyId: "co-1", requestIssueId: "req-1", alert })).toBe("no_conversation");
    expect(inserted).toHaveLength(0);
  });

  it("ignores a support group whose channel is not an active WhatsApp or Telegram channel", async () => {
    const { db } = fakeDb([RESOURCE, []]);
    expect(await supportGroupTarget(db, "co-1")).toEqual({ status: "none" });
  });
});

describe("support group close notice", () => {
  it("tells the group how the request closed and what the customer was told, once per request", async () => {
    const { db, inserted } = fakeDb([RESOURCE, ENDPOINT, CONVERSATION]);
    expect(await recordSupportGroupCloseNotice(db, { companyId: "co-1", requestIssueId: "req-1", reference: "OSA-700", status: "done", reply: "تم الإصلاح" })).toBe(true);
    expect(inserted[0]).toMatchObject({ conversationId: "conv-support", idempotencyKey: "support-closed:req-1" });
    expect((inserted[0]!.payload as { text: string }).text).toBe('OSA-700 closed (done). The customer was told: "تم الإصلاح".');
  });

  it("says 'the standard update' without a reply, and posts nothing without a support group", async () => {
    const withGroup = fakeDb([RESOURCE, ENDPOINT, CONVERSATION]);
    await recordSupportGroupCloseNotice(withGroup.db, { companyId: "co-1", requestIssueId: "req-1", reference: "OSA-700", status: "cancelled", reply: null });
    expect((withGroup.inserted[0]!.payload as { text: string }).text).toContain("closed (cancelled). The customer was told: the standard update.");
    const without = fakeDb([[]]);
    expect(await recordSupportGroupCloseNotice(without.db, { companyId: "co-1", requestIssueId: "req-1", reference: "OSA-700", status: "done", reply: null })).toBe(false);
    expect(without.inserted).toHaveLength(0);
  });
});

describe("support group notice", () => {
  it("posts once per key to the group's latest conversation, and nothing without a group", async () => {
    const { db, inserted } = fakeDb([RESOURCE, ENDPOINT, CONVERSATION]);
    expect(await recordSupportGroupNotice(db, { companyId: "co-1", idempotencyKey: "plan-upgrade-paid:991", text: "OSA-800: paid." })).toBe(true);
    expect(inserted[0]).toMatchObject({ conversationId: "conv-support", idempotencyKey: "plan-upgrade-paid:991" });
    const duplicate = fakeDb([RESOURCE, ENDPOINT, CONVERSATION], { duplicate: true });
    expect(await recordSupportGroupNotice(duplicate.db, { companyId: "co-1", idempotencyKey: "plan-upgrade-paid:991", text: "OSA-800: paid." })).toBe(false);
    const without = fakeDb([[]]);
    expect(await recordSupportGroupNotice(without.db, { companyId: "co-1", idempotencyKey: "k", text: "x" })).toBe(false);
    expect(without.inserted).toHaveLength(0);
  });
});
