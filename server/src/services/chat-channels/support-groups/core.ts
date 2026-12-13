// Kept free of database imports: the WhatsApp adapter and the Telegram
// command bridge use these pure helpers.
import type { ChatProvider } from "@paperclipai/shared";

/**
 * Support team group: staff send /support in a WhatsApp or Telegram group and
 * that group becomes the company's support team group. Paperclip posts an
 * alert there for every new customer request, staff act on an alert by
 * replying to it (1, 2 <text>, 3), and the group gets a notice when the
 * request closes. Stored on the group's chat_endpoint_resources row
 * (metadata.supportGroup); no migration. One support group per company.
 */
export const SUPPORT_ALERT_KEY_PREFIX = "support-alert:";
export const SUPPORT_CLOSED_KEY_PREFIX = "support-closed:";

export interface SupportGroupMarker {
  setByUserId: string | null;
  setAt: string;
}

/** The support-group marker on a resource, or null when absent or malformed. */
export function supportGroupMarker(resource: { metadata?: Record<string, unknown> | null } | null | undefined): SupportGroupMarker | null {
  const raw = resource?.metadata?.supportGroup;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  return {
    setByUserId: typeof value.setByUserId === "string" ? value.setByUserId : null,
    setAt: typeof value.setAt === "string" ? value.setAt : new Date(0).toISOString(),
  };
}

export type SupportGroupCommand = { kind: "set" } | { kind: "clear" } | { kind: "show" } | { kind: "usage" };

function withoutLeadingMentions(text: string): string {
  let value = text.trim();
  for (let i = 0; i < 3 && /^@[\w.+-]+\s+/.test(value); i++) value = value.replace(/^@[\w.+-]+\s+/, "");
  return value;
}

/**
 * `/support` (set), `/support off` (clear), `/support status` (show). A leading
 * @mention and a Telegram "/support@bot" suffix are accepted. Anything else is
 * not a support command (null), so ordinary text is never reinterpreted.
 */
export function parseSupportGroupCommand(text: string): SupportGroupCommand | null {
  const match = /^\/support(?:@[\w.-]+)?(?:\s+([\s\S]*))?$/i.exec(withoutLeadingMentions(text));
  if (!match) return null;
  const rest = (match[1] ?? "").trim().toLowerCase();
  if (!rest || rest === "on" || rest === "set") return { kind: "set" };
  if (rest === "off" || rest === "clear" || rest === "remove") return { kind: "clear" };
  if (rest === "status" || rest === "show") return { kind: "show" };
  return { kind: "usage" };
}

export const SUPPORT_GROUP_USAGE =
  "Send /support to make this group the support team group, /support status to check it, or /support off to stop.";

export const SUPPORT_GROUP_MESSAGES = {
  set: "Done: this group is the support team group. New customer requests will be posted here.",
  setNoConversation:
    "Done: this group is the support team group. New customer requests will be posted here once this group has a conversation with me: mention me here once to start one.",
  alreadySet: "This group is already the support team group. New customer requests are posted here.",
  cleared: "Done: this group is no longer the support team group. New customer requests will not be posted here.",
  notSet: "This group is not the support team group.",
  isClientGroup: "This group is a client group, so it can't also be the support team group. Remove its client first (/client clear), or use another group.",
  clientRefused: "This group is the support team group, so it can't also be a client group. Send /support off first, or use another group.",
} as const;

export type SupportAlertAction =
  | { kind: "take" }
  | { kind: "reply"; text: string }
  | { kind: "close" }
  /** 4: send the plan upgrade's payment link to the customer (plan upgrade alerts only). */
  | { kind: "payment_link" }
  /** 5 <reason / payment info>: apply the plan upgrade now (plan upgrade alerts only, staff-approval roles only). */
  | { kind: "force"; text: string }
  | { kind: "invalid"; reason: "unknown" | "missing_text" | "missing_reason" };

const MAX_STAFF_REPLY = 1500;
const MAX_FORCE_REASON = 1000;

/** Arabic-Indic and Eastern Arabic-Indic digits read as ASCII digits. */
function asciiDigits(text: string): string {
  return text.replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660)).replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0));
}

/**
 * A staff reply to an alert: "1", "2 <text>", "3", "4", "5 <reason / payment
 * info>" (Arabic digits too); anything else is invalid. Whether 4 and 5 fit
 * the alert (only plan upgrades) is checked by the caller.
 */
export function parseSupportAlertAction(text: string): SupportAlertAction {
  const value = asciiDigits(withoutLeadingMentions(text));
  const match = /^([1-5])(?![0-9])[\s.:)\-–]*([\s\S]*)$/.exec(value);
  if (!match) return { kind: "invalid", reason: "unknown" };
  const rest = match[2]!.trim();
  if (match[1] === "2") {
    const reply = rest.slice(0, MAX_STAFF_REPLY).trim();
    return reply ? { kind: "reply", text: reply } : { kind: "invalid", reason: "missing_text" };
  }
  if (match[1] === "5") {
    // The reason keeps the staff member's own words (digits as typed, not converted).
    const original = withoutLeadingMentions(text).replace(/^\s*[5٥۵](?![0-9٠-٩۰-۹])[\s.:)\-–]*/, "").trim();
    const reason = original.slice(0, MAX_FORCE_REASON).trim();
    return reason.length >= 3 ? { kind: "force", text: reason } : { kind: "invalid", reason: "missing_reason" };
  }
  if (rest) return { kind: "invalid", reason: "unknown" };
  return match[1] === "1" ? { kind: "take" } : match[1] === "3" ? { kind: "close" } : { kind: "payment_link" };
}

export const SUPPORT_ACTIONS_LINE = {
  ar: "ردّ على هذه الرسالة بـ: 1 = سأتولاه · 2 <نص> = إغلاق وإرسال <النص> للعميل · 3 = إغلاق دون رد",
  en: "Reply to this message with: 1 = I'll take it · 2 <text> = close and send <text> to the customer · 3 = close without a reply",
} as const;

export const SUPPORT_ACTION_USAGE = `Not understood. ${SUPPORT_ACTIONS_LINE.en}`;

/** The actions line of a plan upgrade alert: the usual three plus 4 (payment link) and 5 (upgrade now). */
export const PLAN_SUPPORT_ACTIONS_LINE = {
  ar: `${SUPPORT_ACTIONS_LINE.ar} · 4 = إرسال رابط الدفع للعميل · 5 <السبب / بيانات الدفع> = ترقية فورية`,
  en: `${SUPPORT_ACTIONS_LINE.en} · 4 = send the payment link to the customer · 5 <reason / payment info> = upgrade now`,
} as const;

export const PLAN_SUPPORT_ACTION_USAGE = `Not understood. ${PLAN_SUPPORT_ACTIONS_LINE.en}`;

/** 4 or 5 on an alert that is not a plan upgrade. */
export const PLAN_ACTION_NOT_APPLICABLE =
  "4 and 5 work only on plan upgrade requests. · الخياران 4 و5 لطلبات ترقية الباقة فقط.\n" + SUPPORT_ACTIONS_LINE.en;

export const FORCE_REASON_USAGE =
  "Add the reason or payment details after 5, for example: 5 bank transfer ref 12345 1035 SAR · أضف السبب أو بيانات الدفع بعد 5، مثال: 5 تحويل بنكي مرجع 12345 بمبلغ 1035 ريال";

/**
 * The quoted message of a staff reply, in the provider message id format the
 * publication worker stored for the alert (WhatsApp: the sidecar message id;
 * Telegram: "<chat id>:<message id>").
 */
export function quotedProviderMessageId(provider: ChatProvider, raw: unknown): string | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  if (provider === "whatsapp") {
    const quotedId = (raw as { quotedId?: unknown }).quotedId;
    return typeof quotedId === "string" && quotedId && quotedId.length <= 256 ? quotedId : null;
  }
  if (provider === "telegram") {
    const value = raw as { chat?: { id?: unknown }; reply_to_message?: { message_id?: unknown; chat?: { id?: unknown } } };
    const messageId = value.reply_to_message?.message_id;
    const chatId = value.reply_to_message?.chat?.id ?? value.chat?.id;
    if (typeof messageId !== "number" || !Number.isSafeInteger(messageId) || messageId <= 0) return null;
    const chat = typeof chatId === "number" && Number.isSafeInteger(chatId) ? String(chatId) : typeof chatId === "string" && /^-?\d+$/.test(chatId) ? chatId : null;
    return chat ? `${chat}:${messageId}` : null;
  }
  return null;
}

const DETAILS_LIMIT = 500;

/** Long digit runs (phone numbers) are hidden from the group; the task keeps the full text. */
export function withoutPhoneNumbers(text: string): string {
  return text.replace(/\+?\d[\d \-().]{7,}\d/g, (match) => (match.replace(/\D/g, "").length >= 9 ? "[number hidden]" : match));
}

/** A display name, never a phone number or a handle made of one. */
export function safeSenderName(name: string | null | undefined): string | null {
  const value = (name ?? "").replace(/\s+/g, " ").trim().slice(0, 80);
  if (!value || /\d{6,}/.test(value.replace(/[\s\-().+]/g, ""))) return null;
  return value;
}

/** Plan names in both languages (kept here so this file needs no platform import). */
export interface SupportLocalizedText {
  en: string;
  ar: string;
}

/** What a plan upgrade alert shows: the quote taken when the request was filed. */
export interface SupportPlanQuote {
  current: { title: SupportLocalizedText; pricePeriod: string | null; end: string | null } | null;
  target: { title: SupportLocalizedText; pricePeriod: string };
  mode: string;
  amount: number;
  vat: number;
  total: number;
  currency: string;
  start: string | null;
  end: string | null;
}

export const PRICE_PERIOD_LABELS: Readonly<Record<string, SupportLocalizedText>> = Object.freeze({
  monthly: { en: "monthly", ar: "شهري" },
  yearly: { en: "yearly", ar: "سنوي" },
});

export const PLAN_MODE_LABELS: Readonly<Record<string, SupportLocalizedText>> = Object.freeze({
  upgrade: { en: "upgrade (price difference until the current end date)", ar: "ترقية (فرق السعر حتى تاريخ الانتهاء الحالي)" },
  renew: { en: "renewal (next period)", ar: "تجديد (الفترة التالية)" },
  new: { en: "new subscription", ar: "اشتراك جديد" },
});

export function periodLabel(period: string | null | undefined): SupportLocalizedText {
  return (period && PRICE_PERIOD_LABELS[period]) || { en: period ?? "-", ar: period ?? "-" };
}

export function formatMoney(value: number, currency: string): string {
  return `${value.toFixed(2)} ${currency}`;
}

export interface SupportAlertInput {
  reference: string;
  kind: "issue" | "feature" | "plan_upgrade";
  /** Plan upgrades only. */
  plan?: SupportPlanQuote | null;
  title: string;
  details: string;
  accountNoun: string;
  account: { name: string; id: string } | null;
  senderName: string | null;
}

/** The alert text (Arabic then English). The caller passes it through projectSafeChatPublication. */
export function supportAlertText(input: SupportAlertInput): string {
  const details = withoutPhoneNumbers(input.details.trim());
  const capped = details.length > DETAILS_LIMIT ? `${details.slice(0, DETAILS_LIMIT).trimEnd()}…` : details;
  const noun = input.accountNoun ? `${input.accountNoun.charAt(0).toUpperCase()}${input.accountNoun.slice(1)}` : "Account";
  const sender = safeSenderName(input.senderName);
  if (input.kind === "plan_upgrade" && input.plan) return planAlertText(input, input.plan, noun, sender, capped);
  const kind = input.kind === "issue" ? { ar: "مشكلة", en: "Problem" } : { ar: "طلب ميزة", en: "Feature request" };
  return [
    `طلب عميل جديد · New customer request: ${input.reference}`,
    `النوع / Kind: ${kind.ar} · ${kind.en}`,
    input.account
      ? `الحساب / ${noun}: ${input.account.name} (id ${input.account.id})`
      : `الحساب / ${noun}: غير مرتبط · not linked`,
    `العنوان / Title: ${withoutPhoneNumbers(input.title)}`,
    `المرسل / From: ${sender ?? "عميل · a customer"}`,
    "التفاصيل / Details:",
    ...capped.split(/\r?\n/).map((line) => `> ${line}`),
    "",
    SUPPORT_ACTIONS_LINE.ar,
    SUPPORT_ACTIONS_LINE.en,
  ].join("\n");
}

function planAlertText(input: SupportAlertInput, plan: SupportPlanQuote, noun: string, sender: string | null, details: string): string {
  const target = periodLabel(plan.target.pricePeriod);
  const mode = PLAN_MODE_LABELS[plan.mode] ?? { en: plan.mode, ar: plan.mode };
  const current = plan.current
    ? `${plan.current.title.ar} · ${plan.current.title.en}${plan.current.pricePeriod ? ` (${periodLabel(plan.current.pricePeriod).ar} · ${periodLabel(plan.current.pricePeriod).en})` : ""}${plan.current.end ? `، حتى / until ${plan.current.end}` : ""}`
    : "لا توجد باقة فعّالة · no active plan";
  return [
    `طلب عميل جديد · New customer request: ${input.reference}`,
    "النوع / Kind: ترقية باقة · Plan upgrade",
    input.account
      ? `الحساب / ${noun}: ${input.account.name} (id ${input.account.id})`
      : `الحساب / ${noun}: غير مرتبط · not linked`,
    `الباقة الحالية / Current plan: ${current}`,
    `الباقة المطلوبة / Requested plan: ${plan.target.title.ar} · ${plan.target.title.en} (${target.ar} · ${target.en})`,
    `الإجمالي شامل الضريبة / Total incl. VAT: ${formatMoney(plan.total, plan.currency)} (${formatMoney(plan.amount, plan.currency)} + VAT ${formatMoney(plan.vat, plan.currency)})`,
    `النوع / Mode: ${mode.ar} · ${mode.en}`,
    ...(plan.start || plan.end ? [`الفترة / Period: ${plan.start ?? "?"} → ${plan.end ?? "?"}`] : []),
    `المرسل / From: ${sender ?? "عميل · a customer"}`,
    ...(details ? ["ملاحظة / Note:", ...details.split(/\r?\n/).map((line) => `> ${line}`)] : []),
    "",
    PLAN_SUPPORT_ACTIONS_LINE.ar,
    PLAN_SUPPORT_ACTIONS_LINE.en,
  ].join("\n");
}

/** The close notice for the support group. */
export function supportClosedText(input: { reference: string; status: "done" | "cancelled"; reply: string | null }): string {
  const told = input.reply ? `"${withoutPhoneNumbers(input.reply).slice(0, 500)}"` : "the standard update";
  return `${input.reference} closed (${input.status}). The customer was told: ${told}.`;
}

/**
 * Support commands and alert replies are staff-only: they never admit a guest
 * (customer) sender, and an unlinked or read-only sender is filtered with this
 * reason (the existing refusal path, no reply). Null for any other message.
 */
export function supportGroupStaffOnlyReason(input: { command: SupportGroupCommand | null; alert: { requestIssueId: string } | null }): string | null {
  if (input.command) return "Only linked team members can manage the support team group";
  if (input.alert) return "Only linked team members can act on support alerts";
  return null;
}
