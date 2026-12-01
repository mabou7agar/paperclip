import { createHash } from "node:crypto";
import { and, asc, eq, gte, inArray, isNull, sql } from "drizzle-orm";
import { activityLog, authUsers, chatExternalPrincipals, chatIdentityLinks, chatPublications, issues, type Db } from "@paperclipai/db";
import { logActivity, publishActivity, type ActivityPublication } from "../activity-log.js";
import { issueService } from "../issues.js";
import { notifyChatPublicationWork } from "../chat-work-notifications.js";
import { projectSafeChatPublication } from "../chat-publication-projection.js";
import { logger } from "../../middleware/logger.js";
import { roleRoutingOf } from "../chat-channels/role-routing.js";
import { recordSupportGroupNotice } from "../chat-channels/support-groups/publications.js";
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
  const linkFailed = new Set(of(PLAN_LINK_FAILED).map((row) => row.details?.requestId).filter((id): id is string => typeof id === "string"));
  const latestLink = of(PLAN_LINK_REQUESTED).filter((row) => typeof row.details?.requestId === "string").at(-1);
  let liveLink: SentLink | null = null;
  let linkAttempt: PlanUpgradeState["linkAttempt"] = { requestId: planRequestId(requestIssueId, "link", 0), attempt: 0, reuse: false };
  if (latestLink) {
    const requestId = latestLink.details!.requestId as string;
    const attempt = attemptNumber(latestLink.details);
    const link = sent.get(requestId) ?? null;
    const ended = link !== null && (resolved.has(link.orderId) || Date.parse(link.expiresAt) <= now.getTime());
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
  return { record, liveLink, linkAttempt, paid: [...resolved.values()].includes("paid"), forced, forceAttempt };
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

/** Actions 4 and 5 of a plan upgrade alert. Each returns the reply for the support group. */
export function planUpgradeActions(db: Db, deps: PlanActionDeps = {}) {
  const platformApi = deps.platformApi ?? platformApiConnectionService(db);
  const staff = deps.staff ?? staffLookup(db);
  const now = deps.now ?? (() => new Date());
  const svc = issueService(db);

  async function sendPaymentLink(input: PlanActionInput): Promise<string> {
    const { issue } = input;
    const reference = issue.identifier ?? issue.id.slice(0, 8);
    const state = planUpgradeState(await planUpgradeRows(db, input.companyId, issue.id), issue.id, now());
    const record = state.record;
    if (!record) return PLAN_ACTION_MESSAGES.notPlanUpgrade;
    if (state.forced || state.paid) return `${reference}: the plan was already upgraded; nothing to send. · تمت ترقية الباقة مسبقًا.`;
    if (state.liveLink)
      return `${reference}: a payment link was already sent to the customer (${formatMoney(state.liveLink.total, state.liveLink.currency)} incl. VAT, valid until ${state.liveLink.expiresAt.slice(0, 16).replace("T", " ")} UTC). It is still open. · تم إرسال رابط دفع للعميل مسبقًا وما زال صالحًا.`;
    const phone = await staffPhoneFor(db, { companyId: input.companyId, userId: input.actorUserId, sender: input.sender });
    if (!phone) return PLAN_ACTION_MESSAGES.noPhone;
    const name = await staffName(db, input.actorUserId);
    const attempt = state.linkAttempt;
    if (!attempt.reuse)
      await audit(db, { companyId: input.companyId, requestIssueId: issue.id, actorUserId: input.actorUserId, action: PLAN_LINK_REQUESTED, details: { requestId: attempt.requestId, attempt: attempt.attempt, packageId: record.packageId, pricePeriod: record.pricePeriod } });
    let link;
    try {
      const client = await platformApi.client(input.companyId);
      link = await planApi(client).paymentLink(record.accountId, {
        requestId: attempt.requestId, packageId: record.packageId, pricePeriod: record.pricePeriod,
        actor: { staffId: input.actorUserId, staffName: name, phone },
      });
    } catch (error) {
      const code = error instanceof PlatformApiError ? error.code : "failed";
      if (!UNCERTAIN_CODES.has(code))
        await audit(db, { companyId: input.companyId, requestIssueId: issue.id, actorUserId: input.actorUserId, action: PLAN_LINK_FAILED, details: { requestId: attempt.requestId, code } });
      logger.warn({ issueId: issue.id, code }, "plan upgrade payment link failed");
      if (UNCERTAIN_CODES.has(code))
        return `${reference}: the payment link could not be confirmed (${platformMessage(error)}). Send 4 again to re-check the same request safely; it never creates a second link.`;
      return `${reference}: no payment link was sent. ${platformMessage(error)}`;
    }
    const target = await requestOriginChatTarget(db, { companyId: input.companyId, originId: issue.originId });
    const text = paymentLinkCustomerText({ reference, url: link.url, packageTitle: link.packageTitle, pricePeriod: link.pricePeriod, total: link.total, currency: link.currency });
    let published = false;
    await db.transaction(async (tx) => {
      if (target) {
        await notifyChatPublicationWork(tx);
        const rows = await tx
          .insert(chatPublications)
          .values({
            companyId: input.companyId,
            endpointId: target.endpointId,
            conversationId: target.conversationId,
            issueId: target.issueId,
            // One message per order: repeating 4 (a replayed link) posts nothing new.
            idempotencyKey: `${PLAN_LINK_KEY_PREFIX}${issue.id}:${link.orderId}`,
            payload: projectSafeChatPublication({ classification: "external", source: "safe_milestone", text }),
            state: "pending",
          })
          .onConflictDoNothing()
          .returning({ id: chatPublications.id });
        published = rows.length > 0;
      }
      // Never the URL (it opens the payment page) and never a number: only what the watcher needs.
      await audit(tx, {
        companyId: input.companyId, requestIssueId: issue.id, actorUserId: input.actorUserId, action: PLAN_LINK_SENT,
        details: {
          requestId: attempt.requestId, orderId: link.orderId, expiresAt: link.expiresAt, status: link.status, amount: link.amount, vat: link.vat,
          total: link.total, currency: link.currency, packageTitle: link.packageTitle, pricePeriod: link.pricePeriod, mode: link.mode,
          sentByUserId: input.actorUserId, accountId: record.accountId, conversationId: target?.conversationId ?? null, published,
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
    const total = formatMoney(link.total, link.currency);
    if (!target)
      return `${reference}: the payment link was created (${total} incl. VAT, 48 hours), but the customer's chat could not be found, so it was not sent. Send it from Paperclip or ask the customer to message us again.`;
    return `${reference}: payment link sent to the customer: ${total} incl. VAT, valid for 48 hours. I'll post here when it is paid or expires. · تم إرسال رابط الدفع للعميل (${total} شامل الضريبة، صالح 48 ساعة).`;
  }

  async function force(input: PlanActionInput, text: string): Promise<string> {
    const { issue } = input;
    const reference = issue.identifier ?? issue.id.slice(0, 8);
    const state = planUpgradeState(await planUpgradeRows(db, input.companyId, issue.id), issue.id, now());
    const record = state.record;
    if (!record) return PLAN_ACTION_MESSAGES.notPlanUpgrade;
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
        details: { requestId: attempt.requestId, attempt: attempt.attempt, reason: attempt.reason, payment: attempt.payment, packageId: record.packageId, pricePeriod: record.pricePeriod, role: member.role },
      });
    }
    const name = await staffName(db, input.actorUserId);
    let result;
    try {
      const client = await platformApi.client(input.companyId);
      result = await planApi(client).force(record.accountId, {
        requestId: attempt.requestId, packageId: record.packageId, pricePeriod: record.pricePeriod,
        reason: attempt.reason!, payment: attempt.payment, actor: { staffId: input.actorUserId, staffName: name, phone },
      });
    } catch (error) {
      const code = error instanceof PlatformApiError ? error.code : "failed";
      if (!UNCERTAIN_CODES.has(code))
        await audit(db, { companyId: input.companyId, requestIssueId: issue.id, actorUserId: input.actorUserId, action: PLAN_FORCE_FAILED, details: { requestId: attempt.requestId, code } });
      logger.warn({ issueId: issue.id, code }, "plan upgrade force failed");
      if (UNCERTAIN_CODES.has(code))
        return `${reference}: the upgrade could not be confirmed (${platformMessage(error)}). It may or may not have been applied. Send 5 again to re-check the same request safely (your earlier reason is reused; it is never applied twice). · لم يتأكد تطبيق الترقية. أرسل 5 مجددًا للتحقق من نفس الطلب.`;
      return `${reference}: the plan was not upgraded. ${platformMessage(error)}`;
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
      payment.amount !== undefined ? formatMoney(payment.amount, payment.currency ?? "SAR") : null,
    ].filter(Boolean).join(", ");
    const openLink = state.liveLink ? " A payment link sent earlier is still open: tell the customer not to pay it." : "";
    try {
      await svc.addComment(issue.id, `${CUSTOMER_REPLY_PREFIX} ${planActiveCustomerReply({ packageTitle: result.packageTitle, pricePeriod: result.pricePeriod, end: result.end })}`, { userId: input.actorUserId });
      if (!CLOSED.has(issue.status)) await svc.update(issue.id, { status: "done", actorUserId: input.actorUserId, companyGuard: issue.companyId });
    } catch (error) {
      logger.warn({ err: error, issueId: issue.id }, "forced plan upgrade applied but the request could not be closed");
      return `${reference}: upgraded now to ${plan.en} (recorded: ${recorded}), but the request could not be closed: close it in Paperclip so the customer is told.${openLink}`;
    }
    return `${reference}: upgraded now to ${plan.en}${result.end ? ` until ${result.end}` : ""} (recorded: ${recorded}). The customer is being told and the request is closed.${openLink} · تمت الترقية فورًا إلى ${plan.ar}.`;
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

export type PlanLinkSweepResult = { examined: number; paid: number; ended: number; pending: number; failed: number };

/**
 * The paid-link watcher. Every couple of minutes: the links sent in the last
 * 48 hours plus the grace period that have no outcome yet are checked with the
 * orders endpoint (outside any transaction). An outcome is applied in its own
 * transaction under a per-order advisory lock that re-checks the outcome was
 * not already recorded, so restarts and concurrent sweeps act once:
 *
 *   paid                        the request closes done with "Reply to customer:" (new plan active), group notice
 *   expired / cancelled / failed group notice; the request stays open (4 sends a new link)
 *   still pending after expiry + grace: treated as expired.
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

  /** Apply one outcome exactly once. Returns false when another sweep already recorded it. */
  async function resolve(candidate: PlanLinkCandidate, state: Exclude<PlanOrderState, "pending">, order: { end: string | null; packageTitle: SupportLocalizedText; pricePeriod: PricePeriod } | null): Promise<boolean> {
    const publications: ActivityPublication[] = [];
    const { link } = candidate;
    const applied = await db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`plan-upgrade-link:${candidate.companyId}:${link.orderId}`}, 0))`);
      const [already] = await tx
        .select({ id: activityLog.id })
        .from(activityLog)
        .where(and(
          eq(activityLog.companyId, candidate.companyId),
          eq(activityLog.entityType, PLAN_UPGRADE_ENTITY),
          eq(activityLog.entityId, candidate.requestIssueId),
          eq(activityLog.action, PLAN_LINK_RESOLVED),
          sql`${activityLog.details} ->> 'orderId' = ${link.orderId}`,
        ))
        .limit(1);
      if (already) return false;
      const [issue] = await tx
        .select()
        .from(issues)
        .where(and(eq(issues.companyId, candidate.companyId), eq(issues.id, candidate.requestIssueId)))
        .for("update");
      const reference = issue?.identifier ?? candidate.requestIssueId.slice(0, 8);
      const open = issue ? !CLOSED.has(issue.status) : false;
      await audit(tx, {
        companyId: candidate.companyId, requestIssueId: candidate.requestIssueId, actorUserId: null, action: PLAN_LINK_RESOLVED,
        details: { orderId: link.orderId, requestId: link.requestId, state, requestWasOpen: open },
      }, publications);
      const plan = planName(order?.packageTitle ?? link.packageTitle, order?.pricePeriod ?? link.pricePeriod);
      if (state === "paid") {
        if (issue && open) {
          // Authored by the team member who sent the link, so the close hook tells the customer once.
          await issuesSvc.addComment(issue.id, `${CUSTOMER_REPLY_PREFIX} ${planActiveCustomerReply({ packageTitle: order?.packageTitle ?? link.packageTitle, pricePeriod: order?.pricePeriod ?? link.pricePeriod, end: order?.end ?? null })}`, { userId: link.sentByUserId }, {}, tx);
          await issuesSvc.update(issue.id, { status: "done", actorUserId: link.sentByUserId, companyGuard: candidate.companyId }, tx, publications);
        }
        await recordSupportGroupNotice(tx, {
          companyId: candidate.companyId,
          idempotencyKey: `plan-upgrade-paid:${link.orderId}`,
          text: open
            ? `${reference}: the customer paid the payment link (${formatMoney(link.total, link.currency)}). The plan ${plan.en} is active; the customer is being told and the request is closed. · دفع العميل رابط الدفع وتم تفعيل الباقة.`
            : `${reference}: the customer paid the payment link (${formatMoney(link.total, link.currency)}) after the request was closed. Check the ${plan.en} plan and whether a refund is needed. · دفع العميل الرابط بعد إغلاق الطلب.`,
        });
      } else {
        const label = state === "expired" ? { en: "expired without payment", ar: "انتهت صلاحيته دون دفع" }
          : state === "cancelled" ? { en: "was cancelled", ar: "أُلغي" }
          : { en: "failed", ar: "فشل" };
        await recordSupportGroupNotice(tx, {
          companyId: candidate.companyId,
          idempotencyKey: `plan-upgrade-link-ended:${link.orderId}`,
          text: `${reference}: the payment link for ${plan.en} ${label.en}. The request stays open: reply 4 to its alert to send a new link, or 5 <reason> to upgrade now. · رابط الدفع ${label.ar}. الطلب ما زال مفتوحًا.`,
        });
      }
      return true;
    });
    for (const publication of publications) publishActivity(publication);
    return applied;
  }

  async function sweep(signal?: AbortSignal): Promise<PlanLinkSweepResult> {
    const result: PlanLinkSweepResult = { examined: 0, paid: 0, ended: 0, pending: 0, failed: 0 };
    for (const candidate of await candidates()) {
      if (signal?.aborted) break;
      result.examined += 1;
      try {
        let state: PlanOrderState;
        let order: Parameters<typeof resolve>[2] = null;
        try {
          const client = await platformApi.client(candidate.companyId);
          const answer = await planApi(client).order(candidate.link.accountId, candidate.link.orderId);
          state = answer.state;
          order = { end: answer.end, packageTitle: answer.packageTitle, pricePeriod: answer.pricePeriod };
        } catch (error) {
          if (error instanceof PlatformApiError && error.code === "order_not_found") state = "failed";
          else throw error;
        }
        if (state === "pending") {
          if (now().getTime() <= Date.parse(candidate.link.expiresAt) + PLAN_LINK_GRACE_MS) {
            result.pending += 1;
            continue;
          }
          state = "expired";
        }
        if (await resolve(candidate, state, order)) {
          if (state === "paid") result.paid += 1;
          else result.ended += 1;
        }
      } catch (error) {
        result.failed += 1;
        logger.warn({ err: error instanceof PlatformApiError ? { code: error.code } : error, requestIssueId: candidate.requestIssueId }, "plan upgrade link check failed");
      }
    }
    return result;
  }

  return { sweep, candidates, resolve };
}
