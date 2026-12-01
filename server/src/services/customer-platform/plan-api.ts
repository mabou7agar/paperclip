import { sanitizeExternalChatUrl } from "../chat-publication-projection.js";
import { normalizeAccountId } from "./queries.js";
import {
  ACTOR_PHONE,
  PlatformApiError,
  STAFF_ID,
  staffDisplayName,
  type LocalizedText,
  type PlatformApiClient,
} from "./platform-api.js";

/**
 * The customer platform's plan endpoints (relative to the account's plan base
 * path, see planBasePathFor):
 *
 *   GET  {base}/plan                         -> current plan and the plans it could buy, with prices
 *   POST {base}/plan-upgrade/payment-link    -> a payment link for one option (48 hours)
 *   POST {base}/plan-upgrade/force           -> apply one option now, with a reason and payment details
 *   GET  {base}/plan-upgrade/orders/{id}     -> the state of an order made by the two above
 *
 * Every POST carries requestId (a UUID; a replay returns the first result) and
 * a staff actor. Responses are validated strictly: anything that does not
 * match the contract is "invalid_response", and the platform's own message
 * text is never relayed.
 */

export const PRICE_PERIODS = ["monthly", "yearly"] as const;
export type PricePeriod = (typeof PRICE_PERIODS)[number];
export const PLAN_MODES = ["upgrade", "renew", "new"] as const;
export type PlanMode = (typeof PLAN_MODES)[number];
/**
 * paid and needs_review (paid but not applied) are final. failed (a declined
 * attempt), expired and cancelled may still turn into paid while a checkout
 * opened before expiry completes.
 */
export const ORDER_STATES = ["pending", "paid", "expired", "cancelled", "failed", "needs_review"] as const;
export type PlanOrderState = (typeof ORDER_STATES)[number];
export const FORCE_PAYMENT_METHODS = ["bank_transfer", "cash", "waived", "other"] as const;
export type ForcePaymentMethod = (typeof FORCE_PAYMENT_METHODS)[number];

export interface PlanPrice {
  pricePeriod: PricePeriod;
  mode: PlanMode;
  amount: number;
  vat: number;
  total: number;
  start: string | null;
  end: string | null;
}

export interface PlanOption {
  packageId: number;
  title: LocalizedText;
  pricePeriods: PlanPrice[];
}

export interface CurrentPlan {
  packageId: number;
  title: LocalizedText;
  pricePeriod: string | null;
  start: string | null;
  end: string | null;
  isTrial: boolean;
}

export interface PlanOptions {
  accountId: string;
  accountName: LocalizedText | null;
  currency: string;
  current: CurrentPlan | null;
  options: PlanOption[];
}

export interface PaymentLink {
  status: "created" | "replayed";
  orderId: string;
  url: string;
  amount: number;
  vat: number;
  total: number;
  currency: string;
  expiresAt: string;
  packageTitle: LocalizedText;
  pricePeriod: PricePeriod;
  mode: PlanMode;
  start: string | null;
  end: string | null;
}

export interface ForcedUpgrade {
  status: "applied" | "replayed";
  orderId: string;
  websitePackageId: string;
  packageTitle: LocalizedText;
  pricePeriod: PricePeriod;
  start: string | null;
  end: string | null;
}

export interface PlanOrder {
  orderId: string;
  state: PlanOrderState;
  paidAt: string | null;
  packageTitle: LocalizedText;
  pricePeriod: PricePeriod;
  end: string | null;
}

export interface PlanStaffActor {
  staffId: string;
  staffName: string;
  /** Full international number, digits only. */
  phone: string;
}

export interface ForcePayment {
  method: ForcePaymentMethod;
  reference?: string;
  amount?: number;
  currency?: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE = /^\d{4}-\d{2}-\d{2}(?:[T ][0-9:.]+(?:Z|[+-]\d{2}:?\d{2})?)?$/;
const CURRENCY = /^[A-Z]{3}$/;
const ORDER_ID = /^[A-Za-z0-9_-]{1,64}$/;
const PAY_PATH = /\/plan-pay\/[A-Za-z0-9_-]{8,256}$/;
const MAX_OPTIONS = 50;
const CONTROL = /[\u0000-\u001f\u007f]/g;

function invalid(noun?: string): PlatformApiError {
  return new PlatformApiError("invalid_response", null, noun);
}

function object(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function title(value: unknown, noun?: string): LocalizedText {
  const raw = object(value);
  const en = typeof raw?.en === "string" ? raw.en.replace(CONTROL, " ").trim().slice(0, 120) : "";
  const ar = typeof raw?.ar === "string" ? raw.ar.replace(CONTROL, " ").trim().slice(0, 120) : "";
  if (!en && !ar) throw invalid(noun);
  return { en: en || ar, ar: ar || en };
}

function optionalTitle(value: unknown): LocalizedText | null {
  try {
    return value === undefined || value === null ? null : title(value);
  } catch {
    return null;
  }
}

function money(value: unknown, noun?: string): number {
  const number = typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value.trim()) ? Number(value) : value;
  if (typeof number !== "number" || !Number.isFinite(number) || number < 0 || number > 10_000_000) throw invalid(noun);
  return Math.round(number * 100) / 100;
}

function date(value: unknown, noun?: string): string | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || !DATE.test(value.trim())) throw invalid(noun);
  return value.trim();
}

function positiveInt(value: unknown, noun?: string): number {
  const number = typeof value === "string" && /^[1-9]\d{0,9}$/.test(value) ? Number(value) : value;
  if (typeof number !== "number" || !Number.isSafeInteger(number) || number <= 0) throw invalid(noun);
  return number;
}

function orderId(value: unknown, noun?: string): string {
  const text = typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? String(value) : typeof value === "string" ? value.trim() : "";
  if (!ORDER_ID.test(text)) throw invalid(noun);
  return text;
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], noun?: string): T {
  if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) throw invalid(noun);
  return value as T;
}

function price(value: unknown, noun?: string): PlanPrice {
  const raw = object(value);
  if (!raw) throw invalid(noun);
  const amount = money(raw.amount, noun);
  const vat = money(raw.vat, noun);
  const total = money(raw.total, noun);
  // The total is what the link charges: it must be the amount plus VAT (to the cent).
  if (Math.abs(amount + vat - total) > 0.011) throw invalid(noun);
  return {
    pricePeriod: oneOf(raw.pricePeriod, PRICE_PERIODS, noun),
    mode: oneOf(raw.mode, PLAN_MODES, noun),
    amount,
    vat,
    total,
    start: date(raw.start, noun),
    end: date(raw.end, noun),
  };
}

export function parsePlanOptions(body: unknown, accountId: string, noun?: string): PlanOptions {
  const raw = object(body);
  if (!raw) throw invalid(noun);
  const echoed = raw.websiteId ?? raw.accountId;
  if (echoed !== undefined && String(echoed) !== accountId) throw invalid(noun);
  if (typeof raw.currency !== "string" || !CURRENCY.test(raw.currency)) throw invalid(noun);
  let current: CurrentPlan | null = null;
  if (raw.current !== null && raw.current !== undefined) {
    const value = object(raw.current);
    if (!value) throw invalid(noun);
    current = {
      packageId: positiveInt(value.packageId, noun),
      title: title(value.title, noun),
      pricePeriod: typeof value.pricePeriod === "string" && /^[a-z_]{1,20}$/.test(value.pricePeriod) ? value.pricePeriod : null,
      start: date(value.start, noun),
      end: date(value.end, noun),
      isTrial: value.isTrial === true,
    };
  }
  if (!Array.isArray(raw.options) || raw.options.length > MAX_OPTIONS) throw invalid(noun);
  const seen = new Set<number>();
  const options = raw.options.map((item) => {
    const option = object(item);
    if (!option || !Array.isArray(option.pricePeriods) || option.pricePeriods.length === 0 || option.pricePeriods.length > PRICE_PERIODS.length) throw invalid(noun);
    const packageId = positiveInt(option.packageId, noun);
    if (seen.has(packageId)) throw invalid(noun);
    seen.add(packageId);
    const prices = option.pricePeriods.map((value) => price(value, noun));
    if (new Set(prices.map((entry) => entry.pricePeriod)).size !== prices.length) throw invalid(noun);
    return { packageId, title: title(option.title, noun), pricePeriods: prices };
  });
  return { accountId, accountName: optionalTitle(raw.academyName ?? raw.accountName), currency: raw.currency, current, options };
}

/** The one priced option for a package and period, or null when the platform does not offer it. */
export function findPlanOption(plan: PlanOptions, packageId: number, pricePeriod: PricePeriod): { option: PlanOption; price: PlanPrice } | null {
  const option = plan.options.find((entry) => entry.packageId === packageId);
  const match = option?.pricePeriods.find((entry) => entry.pricePeriod === pricePeriod);
  return option && match ? { option, price: match } : null;
}

/**
 * The link must be an https URL with no query, fragment or credentials, on a
 * public host, ending in /plan-pay/<token>: the chat projection keeps exactly
 * such a URL, so the customer receives it unchanged.
 */
export function validPaymentUrl(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 1000) return null;
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || !PAY_PATH.test(url.pathname)) return null;
  const safe = sanitizeExternalChatUrl(url.toString());
  return safe === url.toString() ? safe : null;
}

export function parsePaymentLink(body: unknown, expected: { pricePeriod: PricePeriod }, noun?: string): PaymentLink {
  const raw = object(body);
  if (!raw) throw invalid(noun);
  const url = validPaymentUrl(raw.url);
  if (!url) throw invalid(noun);
  if (typeof raw.currency !== "string" || !CURRENCY.test(raw.currency)) throw invalid(noun);
  const expiresAt = typeof raw.expiresAt === "string" && !Number.isNaN(Date.parse(raw.expiresAt)) ? new Date(raw.expiresAt).toISOString() : null;
  if (!expiresAt) throw invalid(noun);
  const pricePeriod = oneOf(raw.pricePeriod, PRICE_PERIODS, noun);
  if (pricePeriod !== expected.pricePeriod) throw invalid(noun);
  const amount = money(raw.amount, noun);
  const vat = money(raw.vat, noun);
  const total = money(raw.total, noun);
  if (Math.abs(amount + vat - total) > 0.011) throw invalid(noun);
  return {
    status: oneOf(raw.status, ["created", "replayed"] as const, noun),
    orderId: orderId(raw.orderId, noun),
    url,
    amount,
    vat,
    total,
    currency: raw.currency,
    expiresAt,
    packageTitle: title(raw.packageTitle, noun),
    pricePeriod,
    mode: oneOf(raw.mode, PLAN_MODES, noun),
    start: date(raw.start, noun),
    end: date(raw.end, noun),
  };
}

export function parseForcedUpgrade(body: unknown, expected: { pricePeriod: PricePeriod }, noun?: string): ForcedUpgrade {
  const raw = object(body);
  if (!raw) throw invalid(noun);
  const pricePeriod = oneOf(raw.pricePeriod, PRICE_PERIODS, noun);
  if (pricePeriod !== expected.pricePeriod) throw invalid(noun);
  return {
    status: oneOf(raw.status, ["applied", "replayed"] as const, noun),
    orderId: orderId(raw.orderId, noun),
    websitePackageId: orderId(raw.websitePackageId, noun),
    packageTitle: title(raw.packageTitle, noun),
    pricePeriod,
    start: date(raw.start, noun),
    end: date(raw.end, noun),
  };
}

export function parsePlanOrder(body: unknown, expectedOrderId: string, noun?: string): PlanOrder {
  const raw = object(body);
  if (!raw) throw invalid(noun);
  if (orderId(raw.orderId, noun) !== expectedOrderId) throw invalid(noun);
  const paidAt = typeof raw.paidAt === "string" && !Number.isNaN(Date.parse(raw.paidAt)) ? new Date(raw.paidAt).toISOString() : null;
  return {
    orderId: expectedOrderId,
    state: oneOf(raw.state, ORDER_STATES, noun),
    paidAt,
    packageTitle: title(raw.packageTitle, noun),
    pricePeriod: oneOf(raw.pricePeriod, PRICE_PERIODS, noun),
    end: date(raw.end, noun),
  };
}

/** A one-line reason for the platform's audit: no control characters, 3 to 1000 characters. */
export function forceReason(value: unknown): string | null {
  const text = (typeof value === "string" ? value : "").replace(CONTROL, " ").replace(/\s+/g, " ").trim().slice(0, 1000).trim();
  return text.length >= 3 ? text : null;
}

function staffActor(source: string, actor: PlanStaffActor, noun?: string): Record<string, unknown> {
  if (!STAFF_ID.test(actor.staffId) || !ACTOR_PHONE.test(actor.phone)) throw new PlatformApiError("invalid_request", null, noun);
  return { source, kind: "staff", staffId: actor.staffId, staffName: staffDisplayName(actor.staffName), phone: actor.phone };
}

function paymentBody(payment: ForcePayment | undefined): Record<string, unknown> {
  if (!payment) return { method: "other" };
  const method = (FORCE_PAYMENT_METHODS as readonly string[]).includes(payment.method) ? payment.method : "other";
  const reference = typeof payment.reference === "string" ? payment.reference.replace(CONTROL, " ").trim().slice(0, 100) : "";
  const amount = typeof payment.amount === "number" && Number.isFinite(payment.amount) && payment.amount > 0 ? Math.round(payment.amount * 100) / 100 : null;
  const currency = typeof payment.currency === "string" && CURRENCY.test(payment.currency) ? payment.currency : null;
  return { method, ...(reference ? { reference } : {}), ...(amount !== null ? { amount } : {}), ...(amount !== null && currency ? { currency } : {}) };
}

/** The quote staff acted on: the platform refuses with quote_changed when its fresh quote differs. */
export interface ExpectedQuote {
  mode: string;
  total: number;
}

function expectedBody(expected: ExpectedQuote): { expectedMode: string; expectedTotal: number } {
  return { expectedMode: expected.mode, expectedTotal: Math.round(expected.total * 100) / 100 };
}

/** The plan endpoints on top of one company's signed client. */
export function planApi(client: Pick<PlatformApiClient, "planRequest" | "profile">) {
  const { profile } = client;
  const noun = profile.accountNoun.en;
  const nounAr = profile.accountNoun.ar;
  const checkRequest = (requestId: string, packageId: number, pricePeriod: string) => {
    if (!UUID.test(requestId) || !Number.isSafeInteger(packageId) || packageId <= 0 || !(PRICE_PERIODS as readonly string[]).includes(pricePeriod))
      throw new PlatformApiError("invalid_request", null, noun, nounAr);
  };
  return {
    async plan(accountId: string): Promise<PlanOptions> {
      const id = normalizeAccountId(accountId);
      return parsePlanOptions(await client.planRequest("GET", id, "/plan"), id, noun);
    },
    async paymentLink(accountId: string, input: { requestId: string; packageId: number; pricePeriod: PricePeriod; expected: ExpectedQuote; actor: PlanStaffActor }): Promise<PaymentLink> {
      checkRequest(input.requestId, input.packageId, input.pricePeriod);
      const body = {
        requestId: input.requestId, packageId: input.packageId, pricePeriod: input.pricePeriod, ...expectedBody(input.expected),
        actor: staffActor(profile.actorSource, input.actor, noun),
      };
      return parsePaymentLink(await client.planRequest("POST", normalizeAccountId(accountId), "/plan-upgrade/payment-link", body), input, noun);
    },
    async force(accountId: string, input: { requestId: string; packageId: number; pricePeriod: PricePeriod; expected: ExpectedQuote; reason: string; payment?: ForcePayment; actor: PlanStaffActor }): Promise<ForcedUpgrade> {
      checkRequest(input.requestId, input.packageId, input.pricePeriod);
      const reason = forceReason(input.reason);
      if (!reason) throw new PlatformApiError("invalid_request", null, noun, nounAr);
      const body = {
        requestId: input.requestId, packageId: input.packageId, pricePeriod: input.pricePeriod, ...expectedBody(input.expected), reason,
        payment: paymentBody(input.payment), actor: staffActor(profile.actorSource, input.actor, noun),
      };
      return parseForcedUpgrade(await client.planRequest("POST", normalizeAccountId(accountId), "/plan-upgrade/force", body), input, noun);
    },
    async order(accountId: string, id: string): Promise<PlanOrder> {
      if (!ORDER_ID.test(id)) throw new PlatformApiError("invalid_request", null, noun, nounAr);
      try {
        return parsePlanOrder(await client.planRequest("GET", normalizeAccountId(accountId), `/plan-upgrade/orders/${id}`), id, noun);
      } catch (error) {
        // A 404 here is an order the platform does not show for this account, not a missing account.
        if (error instanceof PlatformApiError && error.status === 404 && (error.code === "website_not_found" || error.code === "failed"))
          throw new PlatformApiError("order_not_found", 404, noun, nounAr);
        throw error;
      }
    },
  };
}

export type PlanApi = ReturnType<typeof planApi>;
