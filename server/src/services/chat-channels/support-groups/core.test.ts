import { describe, expect, it } from "vitest";
import {
  PLAN_SUPPORT_ACTIONS_LINE,
  SUPPORT_ACTIONS_LINE,
  parseSupportAlertAction,
  parseSupportGroupCommand,
  quotedProviderMessageId,
  safeSenderName,
  supportAlertText,
  supportClosedText,
  supportGroupMarker,
  supportGroupStaffOnlyReason,
  withoutPhoneNumbers,
} from "./core.js";

describe("support group command parsing", () => {
  it("reads set, off and status, with a leading mention or a Telegram bot suffix", () => {
    expect(parseSupportGroupCommand("/support")).toEqual({ kind: "set" });
    expect(parseSupportGroupCommand("@201500000001 /support")).toEqual({ kind: "set" });
    expect(parseSupportGroupCommand("/support@paperclip_bot")).toEqual({ kind: "set" });
    expect(parseSupportGroupCommand("/support off")).toEqual({ kind: "clear" });
    expect(parseSupportGroupCommand("/support@paperclip_bot OFF")).toEqual({ kind: "clear" });
    expect(parseSupportGroupCommand("/support status")).toEqual({ kind: "show" });
    expect(parseSupportGroupCommand("@bot /SUPPORT status")).toEqual({ kind: "show" });
    expect(parseSupportGroupCommand("/support banana")).toEqual({ kind: "usage" });
  });

  it("never reinterprets ordinary text", () => {
    for (const text of ["support", "we need /support here", "/supporters", "/client Academy | 1", "/status", ""])
      expect(parseSupportGroupCommand(text)).toBeNull();
  });

  it("reads the stored marker and ignores malformed ones", () => {
    expect(supportGroupMarker({ metadata: { supportGroup: { setByUserId: "u1", setAt: "2026-11-30T00:00:00.000Z" } } }))
      .toEqual({ setByUserId: "u1", setAt: "2026-11-30T00:00:00.000Z" });
    expect(supportGroupMarker({ metadata: {} })).toBeNull();
    expect(supportGroupMarker({ metadata: { supportGroup: "yes" } })).toBeNull();
    expect(supportGroupMarker(null)).toBeNull();
  });

  it("keeps support commands and alert replies staff-only", () => {
    expect(supportGroupStaffOnlyReason({ command: { kind: "set" }, alert: null })).toContain("support team group");
    expect(supportGroupStaffOnlyReason({ command: null, alert: { requestIssueId: "x" } })).toContain("support alerts");
    expect(supportGroupStaffOnlyReason({ command: null, alert: null })).toBeNull();
  });
});

describe("support alert actions", () => {
  it("maps 1, 2 <text> and 3, including Arabic digits and a leading mention", () => {
    expect(parseSupportAlertAction("1")).toEqual({ kind: "take" });
    expect(parseSupportAlertAction(" ١ ")).toEqual({ kind: "take" });
    expect(parseSupportAlertAction("@bot 3")).toEqual({ kind: "close" });
    expect(parseSupportAlertAction("2 تم الإصلاح، جرّب الآن")).toEqual({ kind: "reply", text: "تم الإصلاح، جرّب الآن" });
    expect(parseSupportAlertAction("2: Fixed.\nPlease retry")).toEqual({ kind: "reply", text: "Fixed.\nPlease retry" });
  });

  it("refuses unknown numbers, extra text on 1 or 3, and 2 without a reply", () => {
    expect(parseSupportAlertAction("6")).toEqual({ kind: "invalid", reason: "unknown" });
    expect(parseSupportAlertAction("12")).toEqual({ kind: "invalid", reason: "unknown" });
    expect(parseSupportAlertAction("who has this?")).toEqual({ kind: "invalid", reason: "unknown" });
    expect(parseSupportAlertAction("1 tomorrow")).toEqual({ kind: "invalid", reason: "unknown" });
    expect(parseSupportAlertAction("2")).toEqual({ kind: "invalid", reason: "missing_text" });
    expect(parseSupportAlertAction("2   ")).toEqual({ kind: "invalid", reason: "missing_text" });
  });

  it("reads the quoted message id in the format the publication worker stored", () => {
    expect(quotedProviderMessageId("whatsapp", { quotedId: "3EB0ABC" })).toBe("3EB0ABC");
    expect(quotedProviderMessageId("whatsapp", { quotedId: null })).toBeNull();
    expect(quotedProviderMessageId("telegram", { chat: { id: -1001234 }, reply_to_message: { message_id: 77 } })).toBe("-1001234:77");
    expect(quotedProviderMessageId("telegram", { chat: { id: -1001234 } })).toBeNull();
    expect(quotedProviderMessageId("slack", { quotedId: "x" })).toBeNull();
  });
});

describe("support alert text", () => {
  const base = {
    reference: "OSA-700", kind: "issue" as const, title: "SMS not sending", accountNoun: "academy",
    account: { name: "Test Academy", id: "48" }, senderName: "Sara",
  };

  it("names the account, kind, reference, title and sender, quotes capped details and ends with the actions line", () => {
    const text = supportAlertText({ ...base, details: `رسائل SMS لا تصل\n${"x".repeat(900)}` });
    expect(text).toContain("OSA-700");
    expect(text).toContain("Problem");
    expect(text).toContain("Academy: Test Academy (id 48)");
    expect(text).toContain("Title: SMS not sending");
    expect(text).toContain("From: Sara");
    expect(text).toContain("> رسائل SMS لا تصل");
    expect(text).not.toContain("x".repeat(600));
    expect(text.endsWith(SUPPORT_ACTIONS_LINE.en)).toBe(true);
    expect(text).toContain(SUPPORT_ACTIONS_LINE.ar);
    expect(text.length).toBeLessThan(2000);
  });

  it("never shows a phone number, as the sender or in the customer's text", () => {
    const text = supportAlertText({ ...base, kind: "feature", account: null, senderName: "+966 50 000 0000", details: "Call me on +966500000000 or 0501234567, order 4521" });
    expect(text).toContain("Feature request");
    expect(text).toContain("not linked");
    expect(text).toContain("a customer");
    expect(text).not.toMatch(/966|0501234567/);
    expect(text).toContain("order 4521");
    expect(safeSenderName("201500000001")).toBeNull();
    expect(safeSenderName("Ahmed")).toBe("Ahmed");
    expect(withoutPhoneNumbers("id 123456")).toBe("id 123456");
  });

  it("says how the request closed and what the customer was told", () => {
    expect(supportClosedText({ reference: "OSA-700", status: "done", reply: "Fixed, try again." }))
      .toBe('OSA-700 closed (done). The customer was told: "Fixed, try again.".');
    expect(supportClosedText({ reference: "OSA-700", status: "cancelled", reply: null }))
      .toBe("OSA-700 closed (cancelled). The customer was told: the standard update.");
  });
});

describe("plan upgrade alerts", () => {
  it("parse 4 and 5 <text>, with Arabic digits and a leading mention", () => {
    expect(parseSupportAlertAction("4")).toEqual({ kind: "payment_link" });
    expect(parseSupportAlertAction("@bot ٤")).toEqual({ kind: "payment_link" });
    expect(parseSupportAlertAction("4 now")).toEqual({ kind: "invalid", reason: "unknown" });
    expect(parseSupportAlertAction("5 bank transfer ref 12345 1035 SAR")).toEqual({ kind: "force", text: "bank transfer ref 12345 1035 SAR" });
    expect(parseSupportAlertAction("٥ تحويل بنكي مرجع ٤٤٥٥")).toEqual({ kind: "force", text: "تحويل بنكي مرجع ٤٤٥٥" });
    expect(parseSupportAlertAction("5")).toEqual({ kind: "invalid", reason: "missing_reason" });
    expect(parseSupportAlertAction("5 ok")).toEqual({ kind: "invalid", reason: "missing_reason" });
    expect(parseSupportAlertAction("6")).toEqual({ kind: "invalid", reason: "unknown" });
    expect(parseSupportAlertAction("55")).toEqual({ kind: "invalid", reason: "unknown" });
  });

  it("show the current and requested plan, the total with VAT and mode, and the extended actions", () => {
    const text = supportAlertText({
      reference: "OSA-800", kind: "plan_upgrade", title: "", details: "please call 0501234567", accountNoun: "academy",
      account: { name: "Test Academy", id: "48" }, senderName: "Sara",
      plan: {
        current: { title: { en: "Basic", ar: "أساسية" }, pricePeriod: "monthly", end: "2030-01-24" },
        target: { title: { en: "Pro", ar: "احترافية" }, pricePeriod: "yearly" },
        mode: "upgrade", amount: 900, vat: 135, total: 1035, currency: "SAR", start: "2026-12-01", end: "2030-01-24",
      },
    });
    expect(text).toContain("Plan upgrade");
    expect(text).toContain("Basic");
    expect(text).toContain("Pro (سنوي · yearly)");
    expect(text).toContain("1035.00 SAR (900.00 SAR + VAT 135.00 SAR)");
    expect(text).toContain("upgrade (price difference");
    expect(text).toContain(PLAN_SUPPORT_ACTIONS_LINE.en);
    expect(text).toContain(PLAN_SUPPORT_ACTIONS_LINE.ar);
    expect(text).not.toContain("0501234567");
    expect(PLAN_SUPPORT_ACTIONS_LINE.en).toContain("4 = send the payment link");
    expect(PLAN_SUPPORT_ACTIONS_LINE.en).toContain("5 <reason / payment info> = upgrade now");
  });

  it("leave problem and feature alerts with the 1/2/3 line only", () => {
    const text = supportAlertText({ reference: "OSA-1", kind: "issue", title: "SMS", details: "x", accountNoun: "academy", account: null, senderName: null });
    expect(text).toContain(SUPPORT_ACTIONS_LINE.en);
    expect(text).not.toContain("4 = send the payment link");
  });
});
