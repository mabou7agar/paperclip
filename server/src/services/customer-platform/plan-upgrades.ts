import { createHash } from "node:crypto";
import { and, asc, eq, gte, inArray, isNull, sql } from "drizzle-orm";
import { activityLog, authUsers, chatEndpointResources, chatExternalPrincipals, chatIdentityLinks, chatPublications, issues, type Db } from "@paperclipai/db";
import { logActivity, publishActivity, type ActivityPublication } from "../activity-log.js";
import { issueService } from "../issues.js";
import { notifyChatPublicationWork } from "../chat-work-notifications.js";
import { projectSafeChatPublication } from "../chat-publication-projection.js";
import { logger } from "../../middleware/logger.js";
import { roleRoutingOf } from "../chat-channels/role-routing.js";
import { recordSupportGroupNotice, supportGroupConversation } from "../chat-channels/support-groups/publications.js";
import { formatMoney, periodLabel, type SupportLocalizedText, type SupportPlanQuote } from "../chat-channels/support-groups/core.js";
import { CUSTOMER_REPLY_PREFIX, requestOriginChatTarget } from "./customer-request-outcome.js";
import { ACTOR_PHONE, PlatformApiError, platformApiConnectionService, type PlatformApiConnectionService } from "./platform-api.js";
import {
  FORCE_PAYMENT_METHODS,
  PRICE_PERIODS,
  forceReason,
  planApi,
  type ForcePayment,
  type ForcePaymentMethod,
  type PlanOrderState,
  type PricePeriod,
} from "./plan-api.js";
import { staffLookup, type StaffLookup } from "./staff-approval.js";

/**
 * Plan upgrades from chat. A plan upgrade request (file_customer_request kind
 * plan_upgrade) carries the option the customer chose from the live plan
 * options. In the support team group staff reply to its alert with:
 *
 *   4                         send the payment link to the customer's chat (any linked member)
 *   5 <reason / payment info> apply the upgrade now (staff-approval roles only)
 *
 * and a periodic watcher checks each open link (at most 48 hours, plus a grace
 * period) until it is paid, expired, cancelled or failed.
 *
 * State lives in the activity log (entity "plan_upgrade", entity id = the
 * request's task id), like account actions: no migration. Every platform POST
 * carries a requestId derived from the request and an attempt number, so a
 * repeat of the same attempt is a replay; a new attempt (a new link after the
 * old one ended, a force after a refused one) gets a new requestId.
 *
 * Customer messages: the link is one chat publication per order; "your new
 * plan is active" goes through the close hook ("Reply to customer:" plus done),
 * so each is posted exactly once. Phone numbers and secrets are never logged
 * or posted; the payment link appears only in the customer's chat.
 */

export const PLAN_UPGRADE_ENTITY = "plan_upgrade";
export const PLAN_UPGRADE_FILED = "plan_upgrade.filed";
export const PLAN_LINK_REQUESTED = "plan_upgrade.link_requested";
export const PLAN_LINK_SENT = "plan_upgrade.link_sent";
export const PLAN_LINK_FAILED = "plan_upgrade.link_failed";
export const PLAN_LINK_RESOLVED = "plan_upgrade.link_resolved";
export const PLAN_FORCE_REQUESTED = "plan_upgrade.force_requested";
export const PLAN_FORCE_FAILED = "plan_upgrade.force_failed";
export const PLAN_FORCED = "plan_upgrade.forced";
/** The link ended unpaid (reported to the group); it is still watched for a late payment. */
export const PLAN_LINK_ENDED = "plan_upgrade.link_ended";
/** A declined payment attempt on a still-valid link (reported to the group once per order). */
export const PLAN_LINK_ATTEMPT_FAILED = "plan_upgrade.link_attempt_failed";
/** The platform's fresh quote after a quote_changed refusal; the next attempt expects it. */
export const PLAN_QUOTE_UPDATED = "plan_upgrade.quote_updated";
/** A request_in_progress answer for one requestId (counted to stop retrying silently). */
export const PLAN_IN_PROGRESS = "plan_upgrade.in_progress";
/** After this many in-progress answers spanning at least this long, staff are told the outcome is unknown. */
export const PLAN_IN_PROGRESS_LIMIT = 3;
export const PLAN_IN_PROGRESS_SPAN_MS = 10 * 60_000;
export const PLAN_LINK_TTL_MS = 48 * 60 * 60_000;
/** After expiry the link is checked for this long more, so a late payment or the platform's "expired" is still seen. */
export const PLAN_LINK_GRACE_MS = 2 * 60 * 60_000;
export const PLAN_LINK_SWEEP_INTERVAL_MS = 2 * 60_000;
export const PLAN_LINK_SWEEP_BATCH = 50;
/**
 * How long a link stays a candidate: well past expiry plus grace, so the
 * "still pending after expiry + grace" fallback and a late payment are seen
 * even if either side was down around the expiry.
 */
export const PLAN_LINK_WATCH_MS = PLAN_LINK_TTL_MS + PLAN_LINK_GRACE_MS + 24 * 60 * 60_000;
export const PLAN_LINK_KEY_PREFIX = "plan-upgrade-link:";

/** Errors after which the platform may or may not have acted: the same attempt (same requestId and body) is retried. */
const UNCERTAIN_CODES = new Set(["timeout", "unavailable", "invalid_response", "request_in_progress"]);
const CLOSED = new Set(["done", "cancelled"]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type IssueRow = typeof issues.$inferSelect;

/** The request and the option quoted when it was filed (activity details of plan_upgrade.filed). */
export interface PlanUpgradeRecord {
  requestIssueId: string;
  accountId: string;
  accountName: string | null;
  conversationId: string;
  packageId: number;
  pricePeriod: PricePeriod;
  quote: SupportPlanQuote;
  /**
   * Where the request was filed: a customer's chat, or a team member's chat
   * (staff mode). Customer messages for a staff-filed request go to the
   * account's client group, else to the support group for staff to forward.
   */
  origin: "customer" | "staff";
}

export interface PlanActivityRow {
  action: string;
  details: Record<string, unknown> | null;
  createdAt: Date;
}

/** A UUID (version 4 layout) derived from the request, the kind of call and the attempt: the same attempt always has the same requestId. */
export function planRequestId(requestIssueId: string, kind: "link" | "force", attempt: number): string {
  const hex = createHash("sha256").update(`plan-upgrade:${kind}:${requestIssueId}:${attempt}`).digest("hex");
  const variant = ((parseInt(hex.slice(16, 18), 16) & 0x3f) | 0x80).toString(16).padStart(2, "0");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${variant}${hex.slice(18, 20)}-${hex.slice(20, 32)}`;
}

function localized(value: unknown): SupportLocalizedText | null {
  const raw = value as { en?: unknown; ar?: unknown } | null;
  return raw && typeof raw === "object" && typeof raw.en === "string" && typeof raw.ar === "string" ? { en: raw.en, ar: raw.ar } : null;
}

function finite(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

/** Read a stored record back; null when anything required is missing or malformed. */
export function parsePlanUpgradeRecord(details: Record<string, unknown> | null | undefined): PlanUpgradeRecord | null {
  if (!details) return null;
  const quote = details.quote as Record<string, unknown> | null | undefined;
  const target = quote?.target as Record<string, unknown> | undefined;
  const current = quote?.current as Record<string, unknown> | null | undefined;
  const targetTitle = localized(target?.title);
  const amount = finite(quote?.amount);
  const vat = finite(quote?.vat);
  const total = finite(quote?.total);
  if (
    typeof details.requestIssueId !== "string" || typeof details.accountId !== "string" || !/^[1-9]\d{0,9}$/.test(details.accountId)
    || typeof details.conversationId !== "string" || typeof details.packageId !== "number" || !Number.isSafeInteger(details.packageId)
    || !(PRICE_PERIODS as readonly unknown[]).includes(details.pricePeriod) || !quote || !targetTitle
    || amount === null || vat === null || total === null || typeof quote.currency !== "string" || typeof quote.mode !== "string"
  ) return null;
  const currentTitle = localized(current?.title);
  return {
    requestIssueId: details.requestIssueId,
    accountId: details.accountId,
    accountName: stringOrNull(details.accountName),
    conversationId: details.conversationId,
    packageId: details.packageId,
    pricePeriod: details.pricePeriod as PricePeriod,
    origin: details.origin === "staff" ? "staff" : "customer",
    quote: {
      current: current && currentTitle ? { title: currentTitle, pricePeriod: stringOrNull(current.pricePeriod), end: stringOrNull(current.end) } : null,
      target: { title: targetTitle, pricePeriod: details.pricePeriod as string },
      mode: quote.mode,
      amount, vat, total,
      currency: quote.currency,
      start: stringOrNull(quote.start),
      end: stringOrNull(quote.end),
    },
  };
}

export interface SentLink {
  requestId: string;
  orderId: string;
  expiresAt: string;
  total: number;
  currency: string;
  packageTitle: SupportLocalizedText;
  pricePeriod: PricePeriod;
  sentByUserId: string;
  accountId: string;
  /** False when the customer's chat could not be found: the link never reached the customer. */
  published: boolean;
}

function parseSentLink(details: Record<string, unknown> | null): SentLink | null {
  if (!details) return null;
  const title = localized(details.packageTitle);
  const total = finite(details.total);
  if (typeof details.requestId !== "string" || typeof details.orderId !== "string" || typeof details.expiresAt !== "string" || Number.isNaN(Date.parse(details.expiresAt))
    || total === null || typeof details.currency !== "string" || !title || !(PRICE_PERIODS as readonly unknown[]).includes(details.pricePeriod)
    || typeof details.sentByUserId !== "string" || typeof details.accountId !== "string") return null;
  return {
    requestId: details.requestId, orderId: details.orderId, expiresAt: details.expiresAt, total, currency: details.currency,
    packageTitle: title, pricePeriod: details.pricePeriod as PricePeriod, sentByUserId: details.sentByUserId, accountId: details.accountId,
    published: details.published !== false,
  };
}

export interface ForceAttempt {
  requestId: string;
  attempt: number;
  /** True: an earlier attempt's outcome is unknown, so it is sent again unchanged (same requestId, reason and payment). */
  reuse: boolean;
  reason?: string;
  payment?: ForcePayment;
}

export interface PlanUpgradeState {
  record: PlanUpgradeRecord | null;
  /** A link sent to the customer that is not resolved and not past its expiry. */
  liveLink: SentLink | null;
  linkAttempt: { requestId: string; attempt: number; reuse: boolean };
  paid: boolean;
  forced: Record<string, unknown> | null;
  forceAttempt: ForceAttempt;
  /** What the next platform call expects: the latest quote_changed quote, else the quote taken at filing. */
  expected: { mode: string; total: number } | null;
}

function attemptNumber(details: Record<string, unknown> | null): number {
  const value = details?.attempt;
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function storedPayment(value: unknown): ForcePayment | undefined {
  const raw = value as Record<string, unknown> | null | undefined;
  if (!raw || typeof raw !== "object" || !(FORCE_PAYMENT_METHODS as readonly unknown[]).includes(raw.method)) return undefined;
  return {
    method: raw.method as ForcePaymentMethod,
    ...(typeof raw.reference === "string" ? { reference: raw.reference } : {}),
    ...(typeof raw.amount === "number" ? { amount: raw.amount } : {}),
    ...(typeof raw.currency === "string" ? { currency: raw.currency } : {}),
  };
}

/** Where a request stands, from its activity rows (oldest first). Pure. */
export function planUpgradeState(rows: readonly PlanActivityRow[], requestIssueId: string, now: Date): PlanUpgradeState {
  const of = (action: string) => rows.filter((row) => row.action === action);
  const filed = of(PLAN_UPGRADE_FILED).at(-1);
  const record = parsePlanUpgradeRecord(filed?.details);

  const sent = new Map<string, SentLink>();
  for (const row of of(PLAN_LINK_SENT)) {
    const link = parseSentLink(row.details);
    if (link) sent.set(link.requestId, link);
  }
  const resolved = new Map<string, string>();
  for (const row of of(PLAN_LINK_RESOLVED)) {
    if (typeof row.details?.orderId === "string" && typeof row.details.state === "string") resolved.set(row.details.orderId, row.details.state);
  }
  const linkEnded = new Set(of(PLAN_LINK_ENDED).map((row) => row.details?.orderId).filter((id): id is string => typeof id === "string"));
  const linkFailed = new Set(of(PLAN_LINK_FAILED).map((row) => row.details?.requestId).filter((id): id is string => typeof id === "string"));
  const latestLink = of(PLAN_LINK_REQUESTED).filter((row) => typeof row.details?.requestId === "string").at(-1);
  let liveLink: SentLink | null = null;
  let linkAttempt: PlanUpgradeState["linkAttempt"] = { requestId: planRequestId(requestIssueId, "link", 0), attempt: 0, reuse: false };
  if (latestLink) {
    const requestId = latestLink.details!.requestId as string;
    const attempt = attemptNumber(latestLink.details);
    const link = sent.get(requestId) ?? null;
    const ended = link !== null && (resolved.has(link.orderId) || linkEnded.has(link.orderId) || Date.parse(link.expiresAt) <= now.getTime());
    // A link that never reached the customer is not live: the next 4 replays the same request and posts it.
    if (link && !ended && link.published) liveLink = link;
    linkAttempt = linkFailed.has(requestId) || ended
      ? { requestId: planRequestId(requestIssueId, "link", attempt + 1), attempt: attempt + 1, reuse: false }
      : { requestId, attempt, reuse: true };
  }

  const forcedRow = of(PLAN_FORCED).at(-1);
  const forced = forcedRow?.details ?? null;
  const forceFailed = new Set(of(PLAN_FORCE_FAILED).map((row) => row.details?.requestId).filter((id): id is string => typeof id === "string"));
  const latestForce = of(PLAN_FORCE_REQUESTED).filter((row) => typeof row.details?.requestId === "string").at(-1);
  let forceAttempt: ForceAttempt = { requestId: planRequestId(requestIssueId, "force", 0), attempt: 0, reuse: false };
  if (latestForce) {
    const requestId = latestForce.details!.requestId as string;
    const attempt = attemptNumber(latestForce.details);
    const reason = typeof latestForce.details!.reason === "string" ? latestForce.details!.reason : null;
    forceAttempt = forceFailed.has(requestId) || !reason
      ? { requestId: planRequestId(requestIssueId, "force", attempt + 1), attempt: attempt + 1, reuse: false }
      : { requestId, attempt, reuse: true, reason, payment: storedPayment(latestForce.details!.payment) };
  }
  const updated = of(PLAN_QUOTE_UPDATED).filter((row) => typeof row.details?.mode === "string" && typeof row.details?.total === "number").at(-1);
  const expected = updated
    ? { mode: updated.details!.mode as string, total: updated.details!.total as number }
    : record ? { mode: record.quote.mode, total: record.quote.total } : null;
  return { record, liveLink, linkAttempt, paid: [...resolved.values()].includes("paid"), forced, forceAttempt, expected };
}

/** Arabic-Indic and Eastern Arabic-Indic digits as ASCII digits. */
function asciiDigits(text: string): string {
  return text.replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660)).replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0));
}

const AR_END = "(?=$|[\\s.,،؛:!?)])";
const AR_START = "(?:^|[\\s(،,])";
const METHOD_PATTERNS: Array<[ForcePaymentMethod, RegExp]> = [
  ["bank_transfer", new RegExp(`\\bbank\\s*transfer\\b|\\bwire\\s*transfer\\b|تحويل\\s*بنكي|حوال[ةه]\\s*بنكي[ةه]?`, "i")],
  ["cash", new RegExp(`\\bcash\\b|${AR_START}(?:كاش|نقد(?:ا|ًا|اً|ي)?)${AR_END}`, "i")],
  ["waived", new RegExp(`\\bwaived?\\b|\\bno\\s+charge\\b|${AR_START}(?:مجان(?:ي|ا|ًا|اً|ية)?|إعفاء|اعفاء|بدون\\s+مقابل)${AR_END}`, "i")],
];
const REFERENCE = /(?:\bref(?:erence)?\b\.?|مرجع|رقم\s+العملية)\s*(?:no\.?|number|رقم)?\s*[:#=]?\s*([A-Za-z0-9][A-Za-z0-9/_-]{1,63})/i;
/** A reference must contain a digit: "ref owner" is not one. */
const HAS_DIGIT = /\d/;
const NUMBER = "(\\d{1,3}(?:,\\d{3})+(?:\\.\\d{1,2})?|\\d{1,7}(?:\\.\\d{1,2})?)";
const CURRENCY_WORD = "(?:(?:SAR|SR|S\\.R\\.?)(?![A-Za-z])|ريال(?:ا|اً)?|ر\\.س\\.?)";
const AMOUNT_AFTER = new RegExp(`(?<![\\d.,])${NUMBER}\\s*${CURRENCY_WORD}`, "gi");
const AMOUNT_BEFORE = new RegExp(`${CURRENCY_WORD}\\s*${NUMBER}(?![\\d.,])`, "gi");

/**
 * Payment details stated plainly in a "5 <text>" reply: one method word
 * (bank transfer / تحويل بنكي, cash / كاش, waived / مجاني), a reference after
 * "ref" or "مرجع", and one amount with SAR or ريال. Anything unclear stays out:
 * two methods or two amounts mean "other" and no amount.
 */
export function parseForcePayment(text: string): ForcePayment {
  const value = asciiDigits(text.normalize("NFKC"));
  const methods = METHOD_PATTERNS.filter(([, pattern]) => pattern.test(value)).map(([method]) => method);
  const method: ForcePaymentMethod = methods.length === 1 ? methods[0]! : "other";
  const candidate = REFERENCE.exec(value)?.[1];
  const reference = candidate && HAS_DIGIT.test(candidate) ? candidate : undefined;
  const amounts = new Set<number>();
  for (const pattern of [AMOUNT_AFTER, AMOUNT_BEFORE]) {
    for (const match of value.matchAll(pattern)) {
      const amount = Number(match[1]!.replace(/,/g, ""));
      if (Number.isFinite(amount) && amount > 0) amounts.add(amount);
    }
  }
  const amount = amounts.size === 1 ? [...amounts][0]! : null;
  return {
    method,
    ...(reference ? { reference } : {}),
    ...(amount !== null ? { amount, currency: "SAR" } : {}),
  };
}

const METHOD_LABELS: Record<ForcePaymentMethod, SupportLocalizedText> = {
  bank_transfer: { en: "bank transfer", ar: "تحويل بنكي" },
  cash: { en: "cash", ar: "نقدًا" },
  waived: { en: "waived", ar: "مجاني" },
  other: { en: "other", ar: "أخرى" },
};

function planName(title: SupportLocalizedText, pricePeriod: string): SupportLocalizedText {
  const period = periodLabel(pricePeriod);
  return { en: `${title.en} (${period.en})`, ar: `${title.ar} (${period.ar})` };
}

/** The message with the payment link for the customer's chat (Arabic, then English). */
export function paymentLinkCustomerText(input: { reference: string; url: string; packageTitle: SupportLocalizedText; pricePeriod: string; total: number; currency: string }): string {
  const plan = planName(input.packageTitle, input.pricePeriod);
  const total = formatMoney(input.total, input.currency);
  return [
    `بخصوص طلبك ${input.reference}: هذا رابط الدفع لباقة ${plan.ar}:`,
    input.url,
    `المبلغ الإجمالي ${total} شامل ضريبة القيمة المضافة. الرابط صالح لمدة 48 ساعة، وتُفعَّل الباقة بعد الدفع مباشرة.`,
    "",
    `About your request ${input.reference}: here is the payment link for the ${plan.en} plan:`,
    input.url,
    `Total ${total} including VAT. The link is valid for 48 hours; the plan is activated as soon as it is paid.`,
  ].join("\n");
}

/** What the customer is told when the new plan is active (the text after "Reply to customer:"). */
export function planActiveCustomerReply(input: { packageTitle: SupportLocalizedText; pricePeriod: string; end: string | null }): string {
  const plan = planName(input.packageTitle, input.pricePeriod);
  const until = input.end ? { ar: ` حتى ${input.end}`, en: ` until ${input.end}` } : { ar: "", en: "" };
  return `تم تفعيل باقتك الجديدة ${plan.ar}${until.ar}. شكرًا لك. · Your new plan ${plan.en} is now active${until.en}. Thank you.`;
}

export const PLAN_ACTION_MESSAGES = {
  noPhone:
    "Your chat number is not available here (Telegram, or a hidden WhatsApp number), and the platform records who acted by number. Send this from your WhatsApp. · رقمك غير متاح هنا (تيليجرام أو رقم واتساب مخفي)، والمنصة تسجّل المنفّذ برقمه. أرسلها من واتساب.",
  notApprover:
    "Only team members with an approval role can upgrade a plan without payment. Send 4 to send the payment link instead. · الترقية دون دفع متاحة فقط لأعضاء الفريق أصحاب صلاحية الموافقة. أرسل 4 لإرسال رابط الدفع بدلًا من ذلك.",
  notPlanUpgrade: "This request has no plan upgrade details, so 4 and 5 cannot be used on it.",
} as const;

function platformMessage(error: unknown): string {
  return error instanceof PlatformApiError ? error.message : "The platform request failed.";
}

/** The sender's number for the platform's audit: their WhatsApp number, else the one WhatsApp number linked to the same team member. */
export async function staffPhoneFor(
  db: Db,
  input: { companyId: string; userId: string; sender: { provider: string; externalId: string } | null },
): Promise<string | null> {
  if (input.sender?.provider === "whatsapp" && ACTOR_PHONE.test(input.sender.externalId)) return input.sender.externalId;
  const rows = await db
    .select({ externalId: chatExternalPrincipals.externalId })
    .from(chatIdentityLinks)
    .innerJoin(chatExternalPrincipals, and(eq(chatExternalPrincipals.id, chatIdentityLinks.principalId), eq(chatExternalPrincipals.companyId, chatIdentityLinks.companyId)))
    .where(and(
      eq(chatIdentityLinks.companyId, input.companyId),
      eq(chatIdentityLinks.paperclipUserId, input.userId),
      eq(chatIdentityLinks.status, "linked"),
      isNull(chatIdentityLinks.revokedAt),
      eq(chatExternalPrincipals.provider, "whatsapp"),
    ))
    .limit(5);
  const phones = [...new Set(rows.map((row) => row.externalId).filter((id) => ACTOR_PHONE.test(id)))];
  return phones.length === 1 ? phones[0]! : null;
}

async function staffName(db: Db, userId: string): Promise<string> {
  const [user] = await db.select({ name: authUsers.name }).from(authUsers).where(eq(authUsers.id, userId)).limit(1);
  return user?.name?.trim() && !user.name.includes("@") ? user.name.trim() : "Staff";
}

export async function planUpgradeRows(db: Db, companyId: string, requestIssueId: string): Promise<PlanActivityRow[]> {
  const rows = await db
    .select({ action: activityLog.action, details: activityLog.details, createdAt: activityLog.createdAt })
    .from(activityLog)
    .where(and(
      eq(activityLog.companyId, companyId),
      eq(activityLog.entityType, PLAN_UPGRADE_ENTITY),
      eq(activityLog.entityId, requestIssueId),
    ))
    .orderBy(asc(activityLog.createdAt))
    .limit(200);
  return rows.map((row) => ({ action: row.action, details: (row.details as Record<string, unknown> | null) ?? null, createdAt: row.createdAt }));
}

/** The stored plan upgrade record of a request, or null when it is not a plan upgrade. */
export async function planUpgradeRecordOf(db: Db, companyId: string, requestIssueId: string): Promise<PlanUpgradeRecord | null> {
  if (!UUID.test(requestIssueId)) return null;
  return planUpgradeState(await planUpgradeRows(db, companyId, requestIssueId), requestIssueId, new Date()).record;
}

type Conn = Db | Parameters<Parameters<Db["transaction"]>[0]>[0];

async function audit(conn: Conn, input: { companyId: string; requestIssueId: string; actorUserId: string | null; action: string; details: Record<string, unknown> }, publications?: ActivityPublication[]) {
  await logActivity(conn as Db, {
    companyId: input.companyId,
    actorType: input.actorUserId ? "user" : "system",
    actorId: input.actorUserId ?? "plan_upgrade_watcher",
    action: input.action,
    entityType: PLAN_UPGRADE_ENTITY,
    entityId: input.requestIssueId,
    issueId: input.requestIssueId,
    details: input.details,
  }, publications);
}

/** Record the quoted option of a newly filed plan upgrade request. */
export async function recordPlanUpgradeFiled(db: Db, input: { companyId: string; actor: { agentId: string; runId: string }; record: PlanUpgradeRecord }): Promise<void> {
  await logActivity(db, {
    companyId: input.companyId,
    actorType: "agent",
    actorId: input.actor.agentId,
    agentId: input.actor.agentId,
    runId: input.actor.runId,
    action: PLAN_UPGRADE_FILED,
    entityType: PLAN_UPGRADE_ENTITY,
    entityId: input.record.requestIssueId,
    issueId: input.record.requestIssueId,
    details: { ...input.record },
  });
}

export interface PlanActionDeps {
  platformApi?: Pick<PlatformApiConnectionService, "client" | "profile">;
  staff?: StaffLookup;
  now?: () => Date;
}

export interface PlanActionInput {
  companyId: string;
  issue: IssueRow;
  actorUserId: string;
  /** The chat principal that sent the reply (from Paperclip's own records). */
  sender: { principalId: string; provider: string; externalId: string } | null;
  /** The channel's setup (roleRouting.memberRoles names chat roles). */
  endpointSetup: Record<string, unknown> | null;
}

/** Where a customer message for a request goes. */
export type CustomerDelivery =
  | { kind: "chat"; via: "origin" | "client_group"; target: { endpointId: string; conversationId: string; issueId: string } }
  /** No customer chat: post it in the support group for staff to forward. */
  | { kind: "relay" };

/** The latest conversation of this company's client group for an account (WhatsApp or Telegram), or null. */
export async function clientGroupTarget(conn: Conn, companyId: string, accountId: string): Promise<{ endpointId: string; conversationId: string; issueId: string } | null> {
  const resources = await conn
    .select({ id: chatEndpointResources.id, endpointId: chatEndpointResources.endpointId })
    .from(chatEndpointResources)
    .where(and(
      eq(chatEndpointResources.companyId, companyId),
      eq(chatEndpointResources.availability, "available"),
      sql`${chatEndpointResources.metadata} -> 'clientGroup' ->> 'academyId' = ${accountId}`,
    ))
    .limit(5);
  for (const resource of resources) {
    const conversation = await supportGroupConversation(conn, { companyId, endpointId: resource.endpointId, resourceId: resource.id });
    if (conversation) return { endpointId: conversation.endpointId, conversationId: conversation.id, issueId: conversation.issueId };
  }
  return null;
}

/**
 * A customer-filed request: the chat it came from. A staff-filed request: the
 * account's client group, else the support group (relay) — never the team
 * member's own chat, which is not the customer's.
 */
export async function customerDelivery(conn: Conn, input: { companyId: string; issue: Pick<IssueRow, "originId">; record: Pick<PlanUpgradeRecord, "origin" | "accountId"> }): Promise<CustomerDelivery | null> {
  if (input.record.origin === "staff") {
    const target = await clientGroupTarget(conn, input.companyId, input.record.accountId);
    return target ? { kind: "chat", via: "client_group", target } : { kind: "relay" };
  }
  const target = await requestOriginChatTarget(conn, { companyId: input.companyId, originId: input.issue.originId });
  return target ? { kind: "chat", via: "origin", target } : null;
}

/** Post a customer message once (by key): to the customer's chat, or relayed to the support group as staffText. Returns whether something was posted. */
async function deliverCustomerMessage(
  conn: Conn,
  input: { companyId: string; delivery: CustomerDelivery | null; idempotencyKey: string; customerText: string; staffText: string },
): Promise<boolean> {
  if (!input.delivery) return false;
  if (input.delivery.kind === "relay")
    return recordSupportGroupNotice(conn, { companyId: input.companyId, idempotencyKey: input.idempotencyKey, text: input.staffText });
  await notifyChatPublicationWork(conn);
  const rows = await conn
    .insert(chatPublications)
    .values({
      companyId: input.companyId,
      endpointId: input.delivery.target.endpointId,
      conversationId: input.delivery.target.conversationId,
      issueId: input.delivery.target.issueId,
      idempotencyKey: input.idempotencyKey,
      payload: projectSafeChatPublication({ classification: "external", source: "safe_milestone", text: input.customerText }),
      state: "pending",
    })
    .onConflictDoNothing()
    .returning({ id: chatPublications.id });
  return rows.length > 0;
}

/**
 * Close a request whose new plan is active, telling the customer once.
 * Customer-filed: "Reply to customer:" plus done (the close hook posts it to
 * their chat). Staff-filed: the close hook tells the team member who filed it,
 * and the customer message goes to the client group (or the support group to
 * forward), keyed per request.
 */
async function closeWithPlanActive(
  conn: Conn,
  svc: ReturnType<typeof issueService>,
  input: { companyId: string; issue: IssueRow; record: PlanUpgradeRecord; actorUserId: string; packageTitle: SupportLocalizedText; pricePeriod: PricePeriod; end: string | null },
  /** Given when conn is the caller's transaction. */
  publications?: ActivityPublication[],
): Promise<"origin" | "client_group" | "support_group" | "none"> {
  const reference = input.issue.identifier ?? input.issue.id.slice(0, 8);
  const customerReply = planActiveCustomerReply({ packageTitle: input.packageTitle, pricePeriod: input.pricePeriod, end: input.end });
  let where: "origin" | "client_group" | "support_group" | "none" = "origin";
  let comment = `${CUSTOMER_REPLY_PREFIX} ${customerReply}`;
  if (input.record.origin === "staff") {
    const delivery = await customerDelivery(conn, input);
    const plan = planName(input.packageTitle, input.pricePeriod);
    await deliverCustomerMessage(conn, {
      companyId: input.companyId, delivery, idempotencyKey: `plan-upgrade-active:${input.issue.id}`,
      customerText: `بخصوص طلبك ${reference}: ${customerReply}`,
      staffText: `${reference}: tell the customer their new plan is active (no customer chat is linked for ${input.record.accountName ?? input.record.accountId}): "${customerReply}"`,
    });
    where = delivery?.kind === "chat" ? "client_group" : delivery ? "support_group" : "none";
    comment = `${CUSTOMER_REPLY_PREFIX} The new plan ${plan.en} is active for ${input.record.accountName ?? input.record.accountId}${input.end ? ` until ${input.end}` : ""}. ${where === "client_group" ? "The customer was told in their group." : "Tell the customer; the message to forward is in the support group."}`;
  }
  // With publications the caller holds a transaction (the watcher): write on it and publish after commit.
  if (publications) {
    await svc.addComment(input.issue.id, comment, { userId: input.actorUserId }, {}, conn);
    if (!CLOSED.has(input.issue.status)) await svc.update(input.issue.id, { status: "done", actorUserId: input.actorUserId, companyGuard: input.companyId }, conn, publications);
  } else {
    await svc.addComment(input.issue.id, comment, { userId: input.actorUserId });
    if (!CLOSED.has(input.issue.status)) await svc.update(input.issue.id, { status: "done", actorUserId: input.actorUserId, companyGuard: input.companyId });
  }
  return where;
}

/** Count an in-progress answer; true once it has repeated long enough that staff must check by hand. */
function inProgressStuck(rows: readonly PlanActivityRow[], requestId: string, now: Date): boolean {
  const seen = rows.filter((row) => row.action === PLAN_IN_PROGRESS && row.details?.requestId === requestId);
  if (seen.length + 1 < PLAN_IN_PROGRESS_LIMIT) return false;
  return now.getTime() - seen[0]!.createdAt.getTime() >= PLAN_IN_PROGRESS_SPAN_MS;
}

const MODE_WORDS: Record<string, string> = { upgrade: "upgrade (price difference)", renew: "renewal", new: "new subscription" };

/** Actions 4 and 5 of a plan upgrade alert. Each returns the reply for the support group. */
export function planUpgradeActions(db: Db, deps: PlanActionDeps = {}) {
  const platformApi = deps.platformApi ?? platformApiConnectionService(db);
  const staff = deps.staff ?? staffLookup(db);
  const now = deps.now ?? (() => new Date());
  const svc = issueService(db);

  /**
   * A refused or unconfirmed call: the reply for the group, after recording
   * what the next attempt needs (a refusal starts a new attempt; quote_changed
   * also stores the fresh quote; repeated in-progress answers stop being silent).
   */
  async function failure(input: PlanActionInput, kind: "link" | "force", requestId: string, rows: readonly PlanActivityRow[], record: PlanUpgradeRecord, error: unknown): Promise<string> {
    const { issue } = input;
    const reference = issue.identifier ?? issue.id.slice(0, 8);
    const code = error instanceof PlatformApiError ? error.code : "failed";
    const base = { companyId: input.companyId, requestIssueId: issue.id, actorUserId: input.actorUserId };
    logger.warn({ issueId: issue.id, code, kind }, "plan upgrade call failed");
    if (code === "request_in_progress") {
      const stuck = inProgressStuck(rows, requestId, now());
      await audit(db, { ...base, action: PLAN_IN_PROGRESS, details: { requestId, kind } });
      if (stuck)
        return `${reference}: the platform has reported this ${kind === "link" ? "payment link" : "upgrade"} as still in progress for over ${Math.round(PLAN_IN_PROGRESS_SPAN_MS / 60_000)} minutes. Its outcome is unknown: check the ${record.accountName ?? `account ${record.accountId}`} plan and orders before doing anything else. · نتيجة الطلب غير معروفة؛ تحقّق قبل أي إجراء آخر.`;
    }
    if (UNCERTAIN_CODES.has(code)) {
      return kind === "link"
        ? `${reference}: the payment link could not be confirmed (${platformMessage(error)}). Send 4 again to re-check the same request safely; it never creates a second link.`
        : `${reference}: the upgrade could not be confirmed (${platformMessage(error)}). It may or may not have been applied. Send 5 again to re-check the same request safely (your earlier reason is reused; it is never applied twice). · لم يتأكد تطبيق الترقية. أرسل 5 مجددًا للتحقق من نفس الطلب.`;
    }
    // A refusal (request_failed included): the next attempt is a new request.
    await audit(db, { ...base, action: kind === "link" ? PLAN_LINK_FAILED : PLAN_FORCE_FAILED, details: { requestId, code } });
    if (code === "quote_changed") {
      const quote = error instanceof PlatformApiError ? error.quote : undefined;
      if (quote) await audit(db, { ...base, action: PLAN_QUOTE_UPDATED, details: { mode: quote.mode, total: quote.total, kind } });
      const now = quote ? `now ${MODE_WORDS[quote.mode] ?? quote.mode}, ${formatMoney(quote.total, record.quote.currency)} incl. VAT` : "check the plan options for the new price";
      return `${reference}: the price or kind of this plan change has changed (${now}), so nothing was done. Reply ${kind === "link" ? "4" : "5 <reason>"} again to proceed at the new quote. · تغيّر السعر أو نوع التغيير؛ ردّ مجددًا للمتابعة بالسعر الجديد.`;
    }
    return kind === "link" ? `${reference}: no payment link was sent. ${platformMessage(error)}` : `${reference}: the plan was not upgraded. ${platformMessage(error)}`;
  }

  async function sendPaymentLink(input: PlanActionInput): Promise<string> {
    const { issue } = input;
    const reference = issue.identifier ?? issue.id.slice(0, 8);
    const rows = await planUpgradeRows(db, input.companyId, issue.id);
    const state = planUpgradeState(rows, issue.id, now());
    const record = state.record;
    if (!record || !state.expected) return PLAN_ACTION_MESSAGES.notPlanUpgrade;
    if (state.forced || state.paid) return `${reference}: the plan was already upgraded; nothing to send. · تمت ترقية الباقة مسبقًا.`;
    if (state.liveLink)
      return `${reference}: a payment link was already sent (${formatMoney(state.liveLink.total, state.liveLink.currency)} incl. VAT, valid until ${state.liveLink.expiresAt.slice(0, 16).replace("T", " ")} UTC). It is still open. · تم إرسال رابط دفع مسبقًا وما زال صالحًا.`;
    const phone = await staffPhoneFor(db, { companyId: input.companyId, userId: input.actorUserId, sender: input.sender });
    if (!phone) return PLAN_ACTION_MESSAGES.noPhone;
    const name = await staffName(db, input.actorUserId);
    const attempt = state.linkAttempt;
    if (!attempt.reuse)
      await audit(db, { companyId: input.companyId, requestIssueId: issue.id, actorUserId: input.actorUserId, action: PLAN_LINK_REQUESTED, details: { requestId: attempt.requestId, attempt: attempt.attempt, packageId: record.packageId, pricePeriod: record.pricePeriod, expected: state.expected } });
    let link;
    try {
      const client = await platformApi.client(input.companyId);
      link = await planApi(client).paymentLink(record.accountId, {
        requestId: attempt.requestId, packageId: record.packageId, pricePeriod: record.pricePeriod, expected: state.expected,
        actor: { staffId: input.actorUserId, staffName: name, phone },
      });
    } catch (error) {
      return failure(input, "link", attempt.requestId, rows, record, error);
    }
    const delivery = await customerDelivery(db, { companyId: input.companyId, issue, record });
    const total = formatMoney(link.total, link.currency);
    const customerText = paymentLinkCustomerText({ reference, url: link.url, packageTitle: link.packageTitle, pricePeriod: link.pricePeriod, total: link.total, currency: link.currency });
    const staffText = `${reference}: no customer chat is linked for ${record.accountName ?? record.accountId}. Send this payment link to the customer: ${link.url} (${total} incl. VAT, valid for 48 hours).`;
    let published = false;
    await db.transaction(async (tx) => {
      // One message per order: repeating 4 (a replayed link) posts nothing new.
      published = await deliverCustomerMessage(tx, { companyId: input.companyId, delivery, idempotencyKey: `${PLAN_LINK_KEY_PREFIX}${issue.id}:${link.orderId}`, customerText, staffText });
      // Never the URL (it opens the payment page) and never a number: only what the watcher needs.
      await audit(tx, {
        companyId: input.companyId, requestIssueId: issue.id, actorUserId: input.actorUserId, action: PLAN_LINK_SENT,
        details: {
          requestId: attempt.requestId, orderId: link.orderId, expiresAt: link.expiresAt, status: link.status, amount: link.amount, vat: link.vat,
          total: link.total, currency: link.currency, packageTitle: link.packageTitle, pricePeriod: link.pricePeriod, mode: link.mode,
          sentByUserId: input.actorUserId, accountId: record.accountId,
          delivery: delivery?.kind === "chat" ? delivery.via : delivery?.kind ?? "none",
          // A replay may find the message already posted: it still reached its destination.
          published: delivery !== null,
        },
      });
    });
    // The person who sent the link owns the request until it is paid; no agent acts on it meanwhile.
    if (issue.status !== "in_progress" || issue.assigneeUserId !== input.actorUserId || issue.assigneeAgentId) {
      try {
        await svc.update(issue.id, { status: "in_progress", assigneeUserId: input.actorUserId, assigneeAgentId: null, actorUserId: input.actorUserId, companyGuard: issue.companyId });
      } catch (error) {
        logger.warn({ err: error, issueId: issue.id }, "plan upgrade request could not be moved to in progress");
      }
    }
    void published;
    if (!delivery)
      return `${reference}: the payment link was created (${total} incl. VAT, 48 hours), but the customer's chat could not be found, so it was not sent. Send 4 again once the customer has messaged us, or send it from Paperclip.`;
    if (delivery.kind === "relay")
      return `${reference}: payment link created (${total} incl. VAT, valid for 48 hours). No customer chat is linked, so it is posted above for you to send to the customer. I'll post here when it is paid or expires.`;
    const where = delivery.via === "client_group" ? "the customer's group" : "the customer";
    return `${reference}: payment link sent to ${where}: ${total} incl. VAT, valid for 48 hours. I'll post here when it is paid or expires. · تم إرسال رابط الدفع للعميل (${total} شامل الضريبة، صالح 48 ساعة).`;
  }

  async function force(input: PlanActionInput, text: string): Promise<string> {
    const { issue } = input;
    const reference = issue.identifier ?? issue.id.slice(0, 8);
    const rows = await planUpgradeRows(db, input.companyId, issue.id);
    const state = planUpgradeState(rows, issue.id, now());
    const record = state.record;
    if (!record || !state.expected) return PLAN_ACTION_MESSAGES.notPlanUpgrade;
    if (state.forced || state.paid) return `${reference}: the plan was already upgraded; nothing was changed. · تمت ترقية الباقة مسبقًا.`;
    // Only staff-approval roles (membership or chat roles), and only when the company turned staff approval on.
    const profile = await platformApi.profile(input.companyId);
    const chatRoles = roleRoutingOf(input.endpointSetup)?.memberRoles ?? {};
    const member = profile.staffApproval.enabled && input.sender
      ? await staff({ companyId: input.companyId, principalId: input.sender.principalId, roles: profile.staffApproval.roles, ...(Object.keys(chatRoles).length > 0 ? { chatRoles } : {}) })
      : null;
    if (!member || member.userId !== input.actorUserId) {
      await audit(db, { companyId: input.companyId, requestIssueId: issue.id, actorUserId: input.actorUserId, action: "plan_upgrade.force_refused", details: { reason: "not_approver" } });
      return PLAN_ACTION_MESSAGES.notApprover;
    }
    const phone = await staffPhoneFor(db, { companyId: input.companyId, userId: input.actorUserId, sender: input.sender });
    if (!phone) return PLAN_ACTION_MESSAGES.noPhone;
    let attempt = state.forceAttempt;
    if (!attempt.reuse) {
      // Numbers that look like phone numbers never reach the platform's audit or ours.
      const reason = forceReason(withoutLongNumbers(text));
      if (!reason) return "Add the reason or payment details after 5 (at least 3 characters).";
      attempt = { ...attempt, reason, payment: parseForcePayment(text) };
      await audit(db, {
        companyId: input.companyId, requestIssueId: issue.id, actorUserId: input.actorUserId, action: PLAN_FORCE_REQUESTED,
        details: { requestId: attempt.requestId, attempt: attempt.attempt, reason: attempt.reason, payment: attempt.payment, packageId: record.packageId, pricePeriod: record.pricePeriod, expected: state.expected, role: member.role },
      });
    }
    const name = await staffName(db, input.actorUserId);
    let result;
    try {
      const client = await platformApi.client(input.companyId);
      result = await planApi(client).force(record.accountId, {
        requestId: attempt.requestId, packageId: record.packageId, pricePeriod: record.pricePeriod, expected: state.expected,
        reason: attempt.reason!, payment: attempt.payment, actor: { staffId: input.actorUserId, staffName: name, phone },
      });
    } catch (error) {
      return failure(input, "force", attempt.requestId, rows, record, error);
    }
    await audit(db, {
      companyId: input.companyId, requestIssueId: issue.id, actorUserId: input.actorUserId, action: PLAN_FORCED,
      details: {
        requestId: attempt.requestId, status: result.status, orderId: result.orderId, websitePackageId: result.websitePackageId,
        packageTitle: result.packageTitle, pricePeriod: result.pricePeriod, start: result.start, end: result.end,
        paymentMethod: attempt.payment?.method ?? "other",
      },
    });
    const plan = planName(result.packageTitle, result.pricePeriod);
    const payment = attempt.payment ?? { method: "other" as const };
    const recorded = [
      METHOD_LABELS[payment.method].en,
      payment.reference ? `ref ${payment.reference}` : null,
      // The platform records 0 when no amount was stated.
      payment.amount !== undefined ? formatMoney(payment.amount, payment.currency ?? "SAR") : "amount 0 (none stated)",
    ].filter(Boolean).join(", ");
    const openLink = state.liveLink ? " A payment link sent earlier is still open: tell the customer not to pay it." : "";
    let where: Awaited<ReturnType<typeof closeWithPlanActive>>;
    try {
      where = await closeWithPlanActive(db, svc, { companyId: input.companyId, issue, record, actorUserId: input.actorUserId, packageTitle: result.packageTitle, pricePeriod: result.pricePeriod, end: result.end });
    } catch (error) {
      logger.warn({ err: error, issueId: issue.id }, "forced plan upgrade applied but the request could not be closed");
      return `${reference}: upgraded now to ${plan.en} (recorded: ${recorded}), but the request could not be closed: close it in Paperclip so the customer is told.${openLink}`;
    }
    const told = where === "support_group" ? "The message for the customer is posted here to forward" : where === "client_group" ? "The customer is being told in their group" : "The customer is being told";
    return `${reference}: upgraded now to ${plan.en}${result.end ? ` until ${result.end}` : ""} (recorded: ${recorded}). ${told} and the request is closed.${openLink} · تمت الترقية فورًا إلى ${plan.ar}.`;
  }

  return { sendPaymentLink, force };
}

/** Long digit runs (phone numbers) out of free text, except a reference right after "ref"/"مرجع". */
function withoutLongNumbers(text: string): string {
  return text.replace(/(\b(?:ref(?:erence)?|مرجع)\b\.?\s*[:#=]?\s*)?(\+?\d[\d \-().]{7,}\d)/gi, (match, label: string | undefined, digits: string) =>
    label ? match : digits.replace(/\D/g, "").length >= 9 ? "[number hidden]" : match);
}

export interface PlanLinkCandidate {
  companyId: string;
  requestIssueId: string;
  link: SentLink;
}

export type PlanLinkSweepResult = { examined: number; paid: number; needsReview: number; ended: number; attemptFailed: number; pending: number; failed: number };

/** What one check of a link leads to. */
export type PlanLinkOutcome =
  | { kind: "paid" }
  | { kind: "needs_review" }
  /** Unpaid past expiry plus grace: tell the group once, keep watching for a late payment. */
  | { kind: "ended"; lastState: PlanOrderState }
  /** A declined payment attempt while the link is still valid: tell the group once. */
  | { kind: "attempt_failed" }
  | { kind: "wait" };

/**
 * Only paid and needs_review are final. failed (a declined card), expired and
 * cancelled are re-checked until expiry plus grace, since a checkout opened
 * before expiry can still complete; after that the link is reported as ended
 * (once) and still watched until the watch window closes, so a late payment
 * is reported too.
 */
export function planLinkOutcome(state: PlanOrderState, expiresAt: string, now: Date): PlanLinkOutcome {
  if (state === "paid") return { kind: "paid" };
  if (state === "needs_review") return { kind: "needs_review" };
  if (now.getTime() > Date.parse(expiresAt) + PLAN_LINK_GRACE_MS) return { kind: "ended", lastState: state };
  if (state === "failed") return { kind: "attempt_failed" };
  return { kind: "wait" };
}

/**
 * The paid-link watcher. Every couple of minutes each link sent within the
 * watch window (48 hours, grace, and a day more) that has no final outcome is
 * checked with the orders endpoint, outside any transaction. A change is
 * applied in its own transaction under a per-order advisory lock that
 * re-checks what was already recorded, so restarts and concurrent sweeps act
 * once (group notices are also keyed per order):
 *
 *   paid          final: the request closes with the customer told the plan is active (once), group notice;
 *                 a request already closed only gets the group notice
 *   needs_review  final: paid but not applied; group notice, no customer message, request stays open
 *   failed        a declined attempt: group notice once, the link stays valid and watched
 *   unpaid after expiry + grace: group notice once ("ended", reply 4 for a new link); still watched
 */
export function planUpgradeLinkWatcher(db: Db, deps: { platformApi?: Pick<PlatformApiConnectionService, "client">; now?: () => Date; batchSize?: number } = {}) {
  const platformApi = deps.platformApi ?? platformApiConnectionService(db);
  const now = deps.now ?? (() => new Date());
  const batchSize = deps.batchSize ?? PLAN_LINK_SWEEP_BATCH;
  const issuesSvc = issueService(db);
  let rotation = 0;

  async function candidates(): Promise<PlanLinkCandidate[]> {
    const since = new Date(now().getTime() - PLAN_LINK_WATCH_MS);
    const sent = await db
      .select({ companyId: activityLog.companyId, entityId: activityLog.entityId, details: activityLog.details })
      .from(activityLog)
      .where(and(eq(activityLog.action, PLAN_LINK_SENT), eq(activityLog.entityType, PLAN_UPGRADE_ENTITY), gte(activityLog.createdAt, since)))
      .orderBy(asc(activityLog.createdAt))
      .limit(500);
    const links = sent.flatMap((row) => {
      const link = parseSentLink((row.details as Record<string, unknown> | null) ?? null);
      return link ? [{ companyId: row.companyId, requestIssueId: row.entityId, link }] : [];
    });
    if (links.length === 0) return [];
    const resolved = await db
      .select({ details: activityLog.details })
      .from(activityLog)
      .where(and(
        eq(activityLog.action, PLAN_LINK_RESOLVED),
        eq(activityLog.entityType, PLAN_UPGRADE_ENTITY),
        inArray(activityLog.entityId, [...new Set(links.map((link) => link.requestIssueId))]),
      ));
    const done = new Set(resolved.map((row) => (row.details as { orderId?: unknown } | null)?.orderId).filter((id): id is string => typeof id === "string"));
    // One candidate per order (a replayed link is logged again), latest record wins.
    const open = [...new Map(links.filter((candidate) => !done.has(candidate.link.orderId)).map((candidate) => [`${candidate.companyId}:${candidate.link.orderId}`, candidate])).values()];
    if (open.length <= batchSize) return open;
    // More open links than one sweep checks: rotate so none is starved.
    const start = (rotation * batchSize) % open.length;
    rotation += 1;
    return [...open.slice(start), ...open.slice(0, start)].slice(0, batchSize);
  }

  /** Apply one outcome once. Returns false when it was already recorded (or nothing to do). */
  async function apply(candidate: PlanLinkCandidate, outcome: Exclude<PlanLinkOutcome, { kind: "wait" }>, order: { end: string | null; packageTitle: SupportLocalizedText; pricePeriod: PricePeriod } | null): Promise<boolean> {
    const publications: ActivityPublication[] = [];
    const { link } = candidate;
    const applied = await db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`plan-upgrade-link:${candidate.companyId}:${link.orderId}`}, 0))`);
      const recorded = await tx
        .select({ action: activityLog.action, details: activityLog.details, createdAt: activityLog.createdAt })
        .from(activityLog)
        .where(and(
          eq(activityLog.companyId, candidate.companyId),
          eq(activityLog.entityType, PLAN_UPGRADE_ENTITY),
          eq(activityLog.entityId, candidate.requestIssueId),
          inArray(activityLog.action, [PLAN_LINK_RESOLVED, PLAN_LINK_ENDED, PLAN_UPGRADE_FILED, PLAN_LINK_ATTEMPT_FAILED]),
        ));
      const forOrder = (action: string) => recorded.some((row) => row.action === action && (row.details as { orderId?: unknown } | null)?.orderId === link.orderId);
      if (forOrder(PLAN_LINK_RESOLVED)) return false;
      if (outcome.kind === "ended" && forOrder(PLAN_LINK_ENDED)) return false;
      if (outcome.kind === "attempt_failed" && forOrder(PLAN_LINK_ATTEMPT_FAILED)) return false;
      const record = parsePlanUpgradeRecord((recorded.filter((row) => row.action === PLAN_UPGRADE_FILED).at(-1)?.details as Record<string, unknown> | null) ?? null);
      const [issue] = await tx
        .select()
        .from(issues)
        .where(and(eq(issues.companyId, candidate.companyId), eq(issues.id, candidate.requestIssueId)))
        .for("update");
      const reference = issue?.identifier ?? candidate.requestIssueId.slice(0, 8);
      const open = issue ? !CLOSED.has(issue.status) : false;
      const packageTitle = order?.packageTitle ?? link.packageTitle;
      const pricePeriod = order?.pricePeriod ?? link.pricePeriod;
      const plan = planName(packageTitle, pricePeriod);
      const total = formatMoney(link.total, link.currency);
      const base = { companyId: candidate.companyId, requestIssueId: candidate.requestIssueId, actorUserId: null };

      if (outcome.kind === "paid") {
        await audit(tx, { ...base, action: PLAN_LINK_RESOLVED, details: { orderId: link.orderId, requestId: link.requestId, state: "paid", requestWasOpen: open } }, publications);
        let told = "the customer is being told";
        if (issue && open && record) {
          // Authored by the team member who sent the link, so the close hook posts it once.
          const where = await closeWithPlanActive(tx, issuesSvc, { companyId: candidate.companyId, issue, record, actorUserId: link.sentByUserId, packageTitle, pricePeriod, end: order?.end ?? null }, publications);
          told = where === "support_group" ? "the message for the customer is posted here to forward" : where === "client_group" ? "the customer is being told in their group" : told;
        }
        await recordSupportGroupNotice(tx, {
          companyId: candidate.companyId,
          idempotencyKey: `plan-upgrade-paid:${link.orderId}`,
          text: issue && open
            ? `${reference}: the customer paid the payment link (${total}). The plan ${plan.en} is active; ${told} and the request is closed. · دفع العميل رابط الدفع وتم تفعيل الباقة.`
            : `${reference}: the customer paid the payment link (${total}) after the request was closed. Check the ${plan.en} plan and whether a refund is needed. · دفع العميل الرابط بعد إغلاق الطلب.`,
        });
        return true;
      }
      if (outcome.kind === "needs_review") {
        await audit(tx, { ...base, action: PLAN_LINK_RESOLVED, details: { orderId: link.orderId, requestId: link.requestId, state: "needs_review", requestWasOpen: open } }, publications);
        await recordSupportGroupNotice(tx, {
          companyId: candidate.companyId,
          idempotencyKey: `plan-upgrade-review:${link.orderId}`,
          text: `${reference}: payment received (${total}) but NOT applied: needs review. The plan or the link changed after it was sent, so ${plan.en} was not activated. The customer has not been told anything; the request stays open. · تم استلام الدفع لكن لم تُطبَّق الباقة: يحتاج مراجعة.`,
        });
        return true;
      }
      if (outcome.kind === "attempt_failed") {
        await audit(tx, { ...base, action: PLAN_LINK_ATTEMPT_FAILED, details: { orderId: link.orderId, requestId: link.requestId } }, publications);
        await recordSupportGroupNotice(tx, {
          companyId: candidate.companyId,
          idempotencyKey: `plan-upgrade-link-attempt-failed:${link.orderId}`,
          text: `${reference}: the customer's last payment attempt for ${plan.en} failed. The link is still valid until ${link.expiresAt.slice(0, 16).replace("T", " ")} UTC; they can try again with it. · فشلت آخر محاولة دفع، والرابط ما زال صالحًا.`,
        });
        return true;
      }
      await audit(tx, { ...base, action: PLAN_LINK_ENDED, details: { orderId: link.orderId, requestId: link.requestId, lastState: outcome.lastState } }, publications);
      const why = outcome.lastState === "cancelled" ? { en: "was cancelled", ar: "أُلغي" } : { en: "expired without payment", ar: "انتهت صلاحيته دون دفع" };
      await recordSupportGroupNotice(tx, {
        companyId: candidate.companyId,
        idempotencyKey: `plan-upgrade-link-ended:${link.orderId}`,
        text: open
          ? `${reference}: the payment link for ${plan.en} ${why.en}. The request stays open: reply 4 to its alert to send a new link, or 5 <reason> to upgrade now. · رابط الدفع ${why.ar}. الطلب ما زال مفتوحًا.`
          : `${reference}: the payment link for ${plan.en} ${why.en}. · رابط الدفع ${why.ar}.`,
      });
      return true;
    });
    for (const publication of publications) publishActivity(publication);
    return applied;
  }

  async function sweep(signal?: AbortSignal): Promise<PlanLinkSweepResult> {
    const result: PlanLinkSweepResult = { examined: 0, paid: 0, needsReview: 0, ended: 0, attemptFailed: 0, pending: 0, failed: 0 };
    for (const candidate of await candidates()) {
      if (signal?.aborted) break;
      result.examined += 1;
      try {
        let state: PlanOrderState;
        let order: Parameters<typeof apply>[2] = null;
        try {
          const client = await platformApi.client(candidate.companyId);
          const answer = await planApi(client).order(candidate.link.accountId, candidate.link.orderId);
          state = answer.state;
          order = { end: answer.end, packageTitle: answer.packageTitle, pricePeriod: answer.pricePeriod };
        } catch (error) {
          // An order the platform no longer shows can never be paid: it ends once expiry plus grace has passed.
          if (error instanceof PlatformApiError && error.code === "order_not_found") state = "cancelled";
          else throw error;
        }
        const outcome = planLinkOutcome(state, candidate.link.expiresAt, now());
        if (outcome.kind === "wait") {
          result.pending += 1;
          continue;
        }
        if (await apply(candidate, outcome, order)) {
          if (outcome.kind === "paid") result.paid += 1;
          else if (outcome.kind === "needs_review") result.needsReview += 1;
          else if (outcome.kind === "ended") result.ended += 1;
          else result.attemptFailed += 1;
        } else result.pending += 1;
      } catch (error) {
        result.failed += 1;
        logger.warn({ err: error instanceof PlatformApiError ? { code: error.code } : error, requestIssueId: candidate.requestIssueId }, "plan upgrade link check failed");
      }
    }
    return result;
  }

  return { sweep, candidates, apply };
}
