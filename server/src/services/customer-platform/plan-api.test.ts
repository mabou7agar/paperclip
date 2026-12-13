import { describe, expect, it, vi } from "vitest";
import { projectSafeChatPublication } from "../chat-publication-projection.js";
import {
  PlatformApiError,
  normalizePlanChanges,
  planBasePathFor,
  platformApiClient,
  platformApiErrorMessage,
  resolvePlatformProfile,
  type PlatformProfile,
} from "./platform-api.js";
import { findPlanOption, parsePaymentLink, parsePlanOptions, parsePlanOrder, planApi, validPaymentUrl } from "./plan-api.js";

const PLAN = {
  websiteId: 48,
  academyName: { ar: "أكاديمية الاختبار", en: "Test Academy" },
  currency: "SAR",
  current: { packageId: 5, title: { ar: "أساسية", en: "Basic" }, pricePeriod: "monthly", start: "2023-10-09", end: "2030-01-24", isTrial: false },
  options: [
    { packageId: 7, title: { ar: "احترافية", en: "Pro" }, pricePeriods: [
      { pricePeriod: "monthly", mode: "upgrade", amount: 120.0, vat: 18.0, total: 138.0, start: "2026-12-01", end: "2030-01-24" },
      { pricePeriod: "yearly", mode: "upgrade", amount: 900.0, vat: 135.0, total: 1035.0, start: "2026-12-01", end: "2030-01-24" },
    ] },
  ],
};

const LINK = {
  status: "created", orderId: 991, url: "https://pay.example.com/plan-pay/AbCdEf0123456789xyz", amount: 900, vat: 135, total: 1035, currency: "SAR",
  expiresAt: "2026-12-03T10:00:00Z", packageTitle: { ar: "احترافية", en: "Pro" }, pricePeriod: "yearly", mode: "upgrade", start: "2026-12-01", end: "2030-01-24",
};

function profile(overrides: Record<string, unknown> = {}): PlatformProfile {
  return resolvePlatformProfile({
    settingsPath: "/api/internal/academies/{accountId}/self-service-settings",
    accountNoun: { en: "academy", ar: "الأكاديمية" },
    actorSource: "paperclip-whatsapp",
    planChanges: { enabled: true, basePath: null },
    ...overrides,
  });
}

describe("plan settings in the profile", () => {
  it("are off by default and derive the plan base path from the settings path", () => {
    const generic = resolvePlatformProfile(null);
    expect(generic.planChanges).toEqual({ enabled: false, basePath: null });
    expect(planBasePathFor(profile(), "48")).toBe("/api/internal/academies/48");
    expect(planBasePathFor(profile({ planChanges: { enabled: true, basePath: "/v2/accounts/{accountId}/billing" } }), "48")).toBe("/v2/accounts/48/billing");
    expect(planBasePathFor(resolvePlatformProfile({ planChanges: { enabled: true, basePath: null } }), "48")).toBeNull();
  });

  it("validates a saved base path like the settings path", () => {
    expect(normalizePlanChanges({ enabled: true })).toEqual({ enabled: true, basePath: null });
    expect(normalizePlanChanges({ enabled: false, basePath: "/api/a/{accountId}/" })).toEqual({ enabled: false, basePath: "/api/a/{accountId}" });
    expect(() => normalizePlanChanges({ enabled: true, basePath: "/api/a" })).toThrow(/\{accountId\}/);
    expect(() => normalizePlanChanges({ enabled: true, basePath: "/api/{accountId}?x=1" })).toThrow(/query/);
    expect(() => normalizePlanChanges({ enabled: "yes" })).toThrow(/enabled/);
  });
});

describe("plan errors", () => {
  it("read in English and Arabic with the company's noun and never name the platform", () => {
    const message = platformApiErrorMessage("academy_disabled", "academy", "الأكاديمية");
    expect(message).toContain("This academy is disabled");
    expect(message).toContain("الأكاديمية");
    for (const code of ["plan_changes_disabled", "package_not_allowed", "period_not_allowed", "no_active_plan_required", "payment_unavailable", "academy_disabled", "order_not_found", "quote_changed", "request_failed"]) {
      const text = platformApiErrorMessage(code, "account", "الحساب");
      expect(text).toMatch(/[؀-ۿ]/);
      expect(text).not.toMatch(/osarh|hermes|hermas|paymob/i);
    }
  });
});

describe("plan response validation", () => {
  it("parses the plan options and finds one priced option", () => {
    const plan = parsePlanOptions(PLAN, "48");
    expect(plan.current).toMatchObject({ packageId: 5, pricePeriod: "monthly", end: "2030-01-24" });
    expect(plan.accountName).toEqual({ ar: "أكاديمية الاختبار", en: "Test Academy" });
    expect(findPlanOption(plan, 7, "yearly")?.price).toMatchObject({ total: 1035, mode: "upgrade" });
    expect(findPlanOption(plan, 7, "monthly")?.price.total).toBe(138);
    expect(findPlanOption(plan, 8, "yearly")).toBeNull();
  });

  it("accepts no current plan and refuses anything off contract", () => {
    expect(parsePlanOptions({ ...PLAN, current: null }, "48").current).toBeNull();
    const bad = (body: unknown) => expect(() => parsePlanOptions(body, "48")).toThrow(PlatformApiError);
    bad({ ...PLAN, websiteId: 49 });
    bad({ ...PLAN, currency: "sar" });
    bad({ ...PLAN, options: [{ ...PLAN.options[0], pricePeriods: [{ ...PLAN.options[0]!.pricePeriods[0], mode: "discount" }] }] });
    bad({ ...PLAN, options: [{ ...PLAN.options[0], pricePeriods: [{ ...PLAN.options[0]!.pricePeriods[0], total: 999 }] }] });
    bad({ ...PLAN, options: [PLAN.options[0], PLAN.options[0]] });
    bad({ ...PLAN, options: "none" });
  });

  it("keeps only payment links the customer receives unchanged", () => {
    const link = parsePaymentLink(LINK, { pricePeriod: "yearly" });
    expect(link).toMatchObject({ orderId: "991", total: 1035, expiresAt: "2026-12-03T10:00:00.000Z" });
    const text = projectSafeChatPublication({ classification: "external", source: "safe_milestone", text: `Pay here: ${link.url}` });
    expect(JSON.stringify(text)).toContain(LINK.url);
    expect(validPaymentUrl("http://pay.example.com/plan-pay/AbCdEf0123456789")).toBeNull();
    expect(validPaymentUrl("https://pay.example.com/plan-pay/AbCdEf0123456789?t=1")).toBeNull();
    expect(validPaymentUrl("https://localhost/plan-pay/AbCdEf0123456789")).toBeNull();
    expect(validPaymentUrl("https://pay.example.com/other/AbCdEf0123456789")).toBeNull();
    expect(() => parsePaymentLink({ ...LINK, pricePeriod: "monthly" }, { pricePeriod: "yearly" })).toThrow(PlatformApiError);
    expect(() => parsePaymentLink({ ...LINK, expiresAt: "soon" }, { pricePeriod: "yearly" })).toThrow(PlatformApiError);
  });

  it("checks an order answer belongs to the order asked about", () => {
    const order = { orderId: 991, state: "paid", paidAt: "2026-12-02T09:00:00Z", packageTitle: { ar: "احترافية", en: "Pro" }, pricePeriod: "yearly", end: "2030-01-24" };
    expect(parsePlanOrder(order, "991")).toMatchObject({ state: "paid", end: "2030-01-24" });
    expect(() => parsePlanOrder(order, "992")).toThrow(PlatformApiError);
    expect(() => parsePlanOrder({ ...order, state: "refunded" }, "991")).toThrow(PlatformApiError);
    expect(parsePlanOrder({ ...order, state: "needs_review" }, "991").state).toBe("needs_review");
  });
});

describe("signed plan requests", () => {
  function client(prof: PlatformProfile, responses: Array<{ status: number; body: unknown }>) {
    const calls: Array<{ url: string; method: string; body?: string }> = [];
    const fetch = vi.fn(async (url: string, init: { method: string; body?: string }) => {
      calls.push({ url, method: init.method, body: init.body });
      const next = responses.shift() ?? { status: 500, body: null };
      return { status: next.status, ok: next.status < 400, text: async () => JSON.stringify(next.body) };
    });
    const api = platformApiClient({ baseUrl: "https://platform.example.com", token: "t".repeat(20), signingSecret: "s".repeat(20), profile: prof }, { fetch, nowSeconds: () => 1_700_000_000 });
    return { api: planApi(api), calls };
  }
  const actor = { staffId: "user-1", staffName: "Sara\nAdmin", phone: "966500000001" };

  it("are refused locally while plan changes are off", async () => {
    const { api, calls } = client(profile({ planChanges: { enabled: false } }), []);
    await expect(api.plan("48")).rejects.toMatchObject({ code: "plan_changes_disabled" });
    expect(calls).toHaveLength(0);
  });

  it("send the staff actor and the parsed payment, at the derived paths", async () => {
    const { api, calls } = client(profile(), [{ status: 200, body: PLAN }, { status: 201, body: LINK }, { status: 201, body: { status: "applied", orderId: 5, websitePackageId: 77, packageTitle: { ar: "احترافية", en: "Pro" }, pricePeriod: "yearly", start: "2026-12-01", end: "2030-01-24" } }]);
    await api.plan("48");
    await api.paymentLink("48", { requestId: "0f0e0d0c-0b0a-4908-8706-050403020100", packageId: 7, pricePeriod: "yearly", expected: { mode: "upgrade", total: 1035 }, actor });
    await api.force("48", { requestId: "1f0e0d0c-0b0a-4908-8706-050403020100", packageId: 7, pricePeriod: "yearly", expected: { mode: "upgrade", total: 1035 }, reason: "bank transfer received", payment: { method: "bank_transfer", reference: "TX1", amount: 1035, currency: "SAR" }, actor });
    expect(calls.map((call) => `${call.method} ${new URL(call.url).pathname}`)).toEqual([
      "GET /api/internal/academies/48/plan",
      "POST /api/internal/academies/48/plan-upgrade/payment-link",
      "POST /api/internal/academies/48/plan-upgrade/force",
    ]);
    expect(JSON.parse(calls[1]!.body!)).toEqual({
      requestId: "0f0e0d0c-0b0a-4908-8706-050403020100", packageId: 7, pricePeriod: "yearly", expectedMode: "upgrade", expectedTotal: 1035,
      actor: { source: "paperclip-whatsapp", kind: "staff", staffId: "user-1", staffName: "Sara Admin", phone: "966500000001" },
    });
    expect(JSON.parse(calls[2]!.body!)).toMatchObject({ reason: "bank transfer received", payment: { method: "bank_transfer", reference: "TX1", amount: 1035, currency: "SAR" } });
  });

  it("refuses a bad requestId or phone before calling", async () => {
    const { api, calls } = client(profile(), []);
    await expect(api.paymentLink("48", { requestId: "nope", packageId: 7, pricePeriod: "yearly", expected: { mode: "upgrade", total: 1035 }, actor })).rejects.toMatchObject({ code: "invalid_request" });
    await expect(api.paymentLink("48", { requestId: "0f0e0d0c-0b0a-4908-8706-050403020100", packageId: 7, pricePeriod: "yearly", expected: { mode: "upgrade", total: 1035 }, actor: { ...actor, phone: "123" } })).rejects.toMatchObject({ code: "invalid_request" });
    expect(calls).toHaveLength(0);
  });

  it("map contract errors, and a 404 order to order_not_found", async () => {
    const { api } = client(profile(), [
      { status: 403, body: { error: "plan_changes_disabled", message: "OSARH says no" } },
      { status: 422, body: { error: "package_not_allowed", message: "raw" } },
      { status: 404, body: { error: "not_found", message: "raw" } },
      { status: 409, body: { error: "quote_changed", message: "raw", quote: { mode: "renew", total: "1200.00" } } },
    ]);
    const disabled = await api.plan("48").catch((error) => error);
    expect(disabled).toMatchObject({ code: "plan_changes_disabled" });
    expect(disabled.message).not.toContain("OSARH");
    expect(disabled.message).toMatch(/[؀-ۿ]/);
    await expect(api.paymentLink("48", { requestId: "0f0e0d0c-0b0a-4908-8706-050403020100", packageId: 9, pricePeriod: "yearly", expected: { mode: "upgrade", total: 1035 }, actor })).rejects.toMatchObject({ code: "package_not_allowed" });
    await expect(api.order("48", "991")).rejects.toMatchObject({ code: "order_not_found" });
    const changed = await api.paymentLink("48", { requestId: "0f0e0d0c-0b0a-4908-8706-050403020100", packageId: 7, pricePeriod: "yearly", expected: { mode: "upgrade", total: 1035 }, actor }).catch((error) => error);
    expect(changed).toMatchObject({ code: "quote_changed", quote: { mode: "renew", total: 1200 } });
    expect(changed.message).toMatch(/[\u0600-\u06FF]/);
  });
});
