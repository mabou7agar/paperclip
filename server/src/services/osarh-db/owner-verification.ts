import { and, eq, inArray } from "drizzle-orm";
import { chatDeliveries, chatExternalPrincipals, chatMessageLinks, issueComments, type Db } from "@paperclipai/db";
import type { OsarhDbCell } from "./sidecar-client.js";
import type { OsarhQueryActor, OsarhQueryService } from "./queries.js";
import type { SupportToolContext } from "./support-tools.js";

/**
 * Who sent the message that woke this run, and whether that person is the
 * academy's verified owner.
 *
 * The sender is the chat principal Paperclip recorded on the inbound delivery
 * of the wake comment (never a display name or a model argument). On WhatsApp
 * that principal's external id is the sender's number in E.164 digits; a
 * sender WhatsApp hides ("lid:<id>") has no number and is never an owner.
 *
 * The owner is the one central `website_managers` row of the conversation's
 * academy with type 'super_admin', status 1, not deleted and a verified
 * mobile, whose number matches the sender's. Stored numbers vary (with or
 * without the country code, a leading 0, "+", "00", spaces), so both sides are
 * reduced to digits and compared in their national and international forms.
 * The stored number is read with a Paperclip-owned query, compared in memory
 * and never returned, logged or shown.
 */

export interface WakeSender {
  principalId: string;
  provider: string;
  externalId: string;
  commentId: string;
  commentCreatedAt: Date;
}

export type OwnerCheck =
  | { owner: true; managerId: number; phoneLast4: string }
  | { owner: false; reason: OwnerRefusalReason };

export type OwnerRefusalReason =
  | "no_sender"
  | "sender_has_no_number"
  | "no_matching_manager"
  | "manager_not_verified"
  | "ambiguous_match"
  | "no_data_source";

/**
 * Calling codes used to split a sender's international number into country
 * code and national number (longest prefix wins). Arab League countries first,
 * then other common origins. A number from a code not listed still matches a
 * stored number written in full international form.
 */
export const CALLING_CODES: readonly string[] = [
  "966", "971", "965", "973", "974", "968", "967", "962", "961", "963", "964", "970", "20", "212", "213", "216", "218", "249", "222", "252", "253", "269",
  "90", "98", "92", "91", "93", "880", "60", "62", "63", "44", "1", "49", "33", "39", "34", "31", "32", "41", "43", "46", "47", "45", "7", "61", "64",
  "27", "234", "254", "255", "256", "251", "86", "81", "82", "65", "66", "84", "55", "52",
];

/** The sender's number as digits, or null for a hidden-id ("lid:") sender or a non-WhatsApp principal. */
export function senderPhoneDigits(sender: Pick<WakeSender, "provider" | "externalId"> | null | undefined): string | null {
  if (!sender || sender.provider !== "whatsapp") return null;
  return /^\d{6,20}$/.test(sender.externalId) ? sender.externalId : null;
}

/** A stored mobile reduced to digits, without a leading international "00". */
export function storedPhoneDigits(value: OsarhDbCell): string | null {
  if (value === null || value === undefined) return null;
  let digits = String(value).replace(/\D+/g, "");
  if (digits.startsWith("00")) digits = digits.slice(2);
  return digits.length >= 6 && digits.length <= 20 ? digits : null;
}

/** Country code and national number of an international number, or null when no listed code fits. */
export function splitInternational(digits: string): { countryCode: string; national: string } | null {
  const match = [...CALLING_CODES].sort((a, b) => b.length - a.length).find((code) => digits.startsWith(code) && digits.length - code.length >= 7);
  return match ? { countryCode: match, national: digits.slice(match.length) } : null;
}

/** Whether a stored mobile is the sender's number (full form, national form, with or without a trunk 0). */
export function phonesMatch(senderDigits: string, stored: OsarhDbCell): boolean {
  const storedDigits = storedPhoneDigits(stored);
  if (!storedDigits) return false;
  if (storedDigits === senderDigits) return true;
  const split = splitInternational(senderDigits);
  if (!split) return false;
  const { countryCode, national } = split;
  const nationalNoTrunk = national.replace(/^0+/, "");
  return [nationalNoTrunk, `0${nationalNoTrunk}`, `${countryCode}0${nationalNoTrunk}`, `${countryCode}${nationalNoTrunk}`].includes(storedDigits);
}

/** Paperclip-owned, read-only: the academy's super admins (bounded). The mobile is compared in memory only. */
export const OWNER_LOOKUP_SQL =
  "SELECT id, mobile, status, deleted_at IS NULL AS live, mobile_verified_at IS NOT NULL AS mobile_verified " +
  "FROM website_managers WHERE website_id = ? AND type = 'super_admin' ORDER BY id ASC LIMIT 50";

function truthy(value: OsarhDbCell): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value === 1;
  return ["1", "true"].includes(String(value ?? "").trim().toLowerCase());
}

/** Decide from the super-admin rows: exactly one active, verified, matching row is the owner. */
export function decideOwner(senderDigits: string | null, rows: Array<Record<string, OsarhDbCell>>): OwnerCheck {
  if (!senderDigits) return { owner: false, reason: "sender_has_no_number" };
  const matching = rows.filter((row) => phonesMatch(senderDigits, row.mobile ?? null));
  if (matching.length === 0) return { owner: false, reason: "no_matching_manager" };
  const qualifying = matching.filter((row) => truthy(row.status ?? null) && truthy(row.live ?? null) && truthy(row.mobile_verified ?? null));
  if (qualifying.length > 1) return { owner: false, reason: "ambiguous_match" };
  if (qualifying.length === 0) return { owner: false, reason: "manager_not_verified" };
  const managerId = Number(qualifying[0]!.id);
  if (!Number.isSafeInteger(managerId) || managerId <= 0) return { owner: false, reason: "no_matching_manager" };
  return { owner: true, managerId, phoneLast4: senderDigits.slice(-4) };
}

/** Look the sender up among the academy's super admins through the company's academy data source. */
export async function verifyAcademyOwner(
  queries: Pick<OsarhQueryService, "run">,
  input: { companyId: string; databaseId: string | null; actor: OsarhQueryActor; academyId: string; sender: Pick<WakeSender, "provider" | "externalId"> | null },
): Promise<OwnerCheck> {
  if (!input.sender) return { owner: false, reason: "no_sender" };
  const digits = senderPhoneDigits(input.sender);
  if (!digits) return { owner: false, reason: "sender_has_no_number" };
  if (!input.databaseId) return { owner: false, reason: "no_data_source" };
  const answer = await queries.run({
    companyId: input.companyId,
    databaseId: input.databaseId,
    actor: input.actor,
    academyId: input.academyId,
    scope: "central",
    sql: OWNER_LOOKUP_SQL,
    params: [Number(input.academyId)],
    tool: "academy_owner_check",
    maxQueriesPerRun: 20,
    unmaskedColumns: ["mobile"],
  });
  const rows = answer.rows.map((row) => Object.fromEntries(answer.columns.map((column, index) => [column, row[index] ?? null])));
  return decideOwner(digits, rows);
}

/** Comment ids that woke the run, oldest first (the last one is SupportToolContext.wakeCommentId). */
export function wakeCommentIdsOf(context: Pick<SupportToolContext, "wakeCommentId" | "wakeCommentIds">): string[] {
  const ids = [...(context.wakeCommentIds ?? [])];
  if (context.wakeCommentId && !ids.includes(context.wakeCommentId)) ids.push(context.wakeCommentId);
  return ids;
}

/**
 * The chat principals behind the run's wake comments: inbound messages of this
 * conversation only, linked through their delivery. A comment with no inbound
 * delivery (a board comment, an agent's own) has no sender.
 */
export async function wakeSenders(db: Db, context: SupportToolContext): Promise<WakeSender[]> {
  const ids = wakeCommentIdsOf(context);
  if (!context.conversation || ids.length === 0) return [];
  const rows = await db
    .select({
      principalId: chatExternalPrincipals.id,
      provider: chatExternalPrincipals.provider,
      externalId: chatExternalPrincipals.externalId,
      commentId: issueComments.id,
      commentCreatedAt: issueComments.createdAt,
    })
    .from(chatMessageLinks)
    .innerJoin(chatDeliveries, and(eq(chatDeliveries.id, chatMessageLinks.deliveryId), eq(chatDeliveries.companyId, chatMessageLinks.companyId)))
    .innerJoin(chatExternalPrincipals, and(eq(chatExternalPrincipals.id, chatDeliveries.principalId), eq(chatExternalPrincipals.companyId, chatDeliveries.companyId)))
    .innerJoin(issueComments, and(eq(issueComments.id, chatMessageLinks.commentId), eq(issueComments.companyId, chatMessageLinks.companyId)))
    .where(and(
      eq(chatMessageLinks.companyId, context.companyId),
      eq(chatMessageLinks.conversationId, context.conversation.id),
      eq(chatMessageLinks.direction, "inbound"),
      inArray(chatMessageLinks.commentId, ids),
      eq(issueComments.issueId, context.issue.id),
    ))
    .limit(50);
  return rows.map((row) => ({ ...row, provider: String(row.provider) }));
}

/**
 * The one person behind the run's wake messages, or null when the run was
 * not woken by an inbound message or by messages from more than one person.
 */
export function singleSender(senders: WakeSender[], context: Pick<SupportToolContext, "wakeCommentId" | "wakeCommentIds">): WakeSender | null {
  const ids = wakeCommentIdsOf(context);
  if (ids.length === 0) return null;
  const relevant = senders.filter((sender) => ids.includes(sender.commentId));
  // Every wake comment must be an inbound message, all from one principal.
  if (ids.some((id) => !relevant.some((sender) => sender.commentId === id))) return null;
  const principals = new Set(relevant.map((sender) => sender.principalId));
  if (principals.size !== 1) return null;
  return relevant.find((sender) => sender.commentId === context.wakeCommentId) ?? relevant.at(-1) ?? null;
}
