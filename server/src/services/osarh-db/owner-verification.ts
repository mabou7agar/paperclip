import { and, eq, inArray } from "drizzle-orm";
import { chatDeliveries, chatExternalPrincipals, chatMessageLinks, issueComments, type Db } from "@paperclipai/db";
import type { OsarhDbCell } from "./sidecar-client.js";
import type { OsarhQueryActor, OsarhQueryService } from "./queries.js";
import type { SupportToolContext } from "./support-tools.js";
import { DEFAULT_ACADEMY_COUNTRY_CODE, phonesMatch } from "./phone-numbers.js";

export { CALLING_CODES, phonesMatch, splitInternational, storedPhoneDigits } from "./phone-numbers.js";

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
 * reduced to digits and compared: international forms always, national forms
 * only when the sender's country is the academy's (default 966).
 * The stored number is read with a Paperclip-owned query, compared in memory
 * and never returned, logged or shown.
 */

export interface WakeSender {
  principalId: string;
  provider: string;
  externalId: string;
  commentId: string;
  commentCreatedAt: Date;
  /** The message text as received (the inbound comment body). */
  text: string | null;
}

export type OwnerCheck =
  | { owner: true; managerId: number; phone: string }
  | { owner: false; reason: OwnerRefusalReason };

export type OwnerRefusalReason =
  | "no_sender"
  | "sender_has_no_number"
  | "no_matching_manager"
  | "manager_not_verified"
  | "ambiguous_match"
  | "no_data_source";

/** The sender's number as digits, or null for a hidden-id ("lid:") sender or a non-WhatsApp principal. */
export function senderPhoneDigits(sender: Pick<WakeSender, "provider" | "externalId"> | null | undefined): string | null {
  if (!sender || sender.provider !== "whatsapp") return null;
  return /^\d{6,20}$/.test(sender.externalId) ? sender.externalId : null;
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
export function decideOwner(
  senderDigits: string | null,
  rows: Array<Record<string, OsarhDbCell>>,
  academyCountryCode: string = DEFAULT_ACADEMY_COUNTRY_CODE,
): OwnerCheck {
  if (!senderDigits) return { owner: false, reason: "sender_has_no_number" };
  const matching = rows.filter((row) => phonesMatch(senderDigits, row.mobile ?? null, academyCountryCode));
  if (matching.length === 0) return { owner: false, reason: "no_matching_manager" };
  const qualifying = matching.filter((row) => truthy(row.status ?? null) && truthy(row.live ?? null) && truthy(row.mobile_verified ?? null));
  if (qualifying.length > 1) return { owner: false, reason: "ambiguous_match" };
  if (qualifying.length === 0) return { owner: false, reason: "manager_not_verified" };
  const managerId = Number(qualifying[0]!.id);
  if (!Number.isSafeInteger(managerId) || managerId <= 0) return { owner: false, reason: "no_matching_manager" };
  // The full number goes only to OSARH (actor.phone), never to a log or the model.
  if (!/^[1-9]\d{7,14}$/.test(senderDigits)) return { owner: false, reason: "sender_has_no_number" };
  return { owner: true, managerId, phone: senderDigits };
}

/** Look the sender up among the academy's super admins through the company's academy data source. */
export async function verifyAcademyOwner(
  queries: Pick<OsarhQueryService, "run">,
  input: {
    companyId: string;
    databaseId: string | null;
    actor: OsarhQueryActor;
    academyId: string;
    sender: Pick<WakeSender, "provider" | "externalId"> | null;
    /** The academy's country for national-form numbers; default 966. */
    academyCountryCode?: string | null;
  },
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
  return decideOwner(digits, rows, input.academyCountryCode ?? DEFAULT_ACADEMY_COUNTRY_CODE);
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
      text: issueComments.body,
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
  return rows.map((row) => ({ ...row, provider: String(row.provider), text: typeof row.text === "string" ? row.text : null }));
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
