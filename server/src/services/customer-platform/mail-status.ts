import { createHash } from "node:crypto";
import { placeholderCount } from "./configured-sql.js";
import { CustomerDbQueryError, type CustomerDbQueryService } from "./queries.js";
import type { MailLookupSettings } from "./platform-api.js";

/** At most this many emails are returned to the agent. */
export const MAIL_STATUS_MAX_MESSAGES = 20;

const EMAIL_SHAPE = /^[^\s@]{1,64}@[^\s@]{1,253}\.[^\s@]{2,}$/u;

/**
 * The address fingerprint the platform stores: sha256 of the trimmed,
 * lower-cased address (hex). Null when the text is not an email address.
 */
export function mailFingerprint(email: unknown): string | null {
  const text = typeof email === "string" ? email.trim().toLowerCase() : "";
  if (text.length < 3 || text.length > 254 || !EMAIL_SHAPE.test(text)) return null;
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** messagesSql parameters: the fingerprint first, then the account id (or null) for every later `?`. */
export function mailMessagesParams(sql: string, fingerprint: string, accountId: string | null): Array<string | number | null> {
  const count = placeholderCount(sql);
  const account = accountId === null ? null : Number(accountId);
  return Array.from({ length: count }, (_, index) => (index === 0 ? fingerprint : account));
}

function parsedCell(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const text = value.trim();
  if (!(text.startsWith("{") || text.startsWith("["))) return value;
  try {
    return JSON.parse(text);
  } catch {
    return value;
  }
}

function rowObjects(result: { columns: string[]; rows: unknown[][] }, limit: number): Record<string, unknown>[] {
  return result.rows.slice(0, limit).map((row) => Object.fromEntries(result.columns.map((column, index) => [column, parsedCell(row[index] ?? null)])));
}

/**
 * One address's recent emails and blocks, from the company's saved mail SQL on
 * the central database. Only the fingerprint is sent to the database; the
 * results pass the usual masking. In customer mode the account is required
 * and blocks are shown only when that account sent the address something, so
 * a customer cannot probe addresses that are not theirs.
 */
export async function mailStatusAnswer(queries: CustomerDbQueryService, input: {
  companyId: string;
  databaseId: string;
  actor: { agentId: string; runId: string; issueId: string };
  lookup: MailLookupSettings;
  email: unknown;
  accountId: string | null;
  mode: "customer" | "staff";
}): Promise<Record<string, unknown>> {
  const fingerprint = mailFingerprint(input.email);
  if (!fingerprint) throw new CustomerDbQueryError("invalid_input", "Give one full email address, for example name@example.com.");
  if (input.mode === "customer" && input.accountId === null)
    throw new CustomerDbQueryError("account_not_linked", "No account is linked to this conversation yet; the team will need to answer.");
  const base = { companyId: input.companyId, databaseId: input.databaseId, actor: input.actor, accountId: input.accountId, scope: "central" as const };
  const messages = await queries.run({
    ...base,
    sql: input.lookup.messagesSql,
    params: mailMessagesParams(input.lookup.messagesSql, fingerprint, input.accountId),
    tool: "mail_status",
  });
  const emails = rowObjects(messages, MAIL_STATUS_MAX_MESSAGES);
  let blocks: Record<string, unknown>[] | null = null;
  if (input.lookup.blocksSql && (input.mode === "staff" || emails.length > 0)) {
    const found = await queries.run({
      ...base,
      sql: input.lookup.blocksSql,
      params: Array.from({ length: placeholderCount(input.lookup.blocksSql) }, () => fingerprint),
      tool: "mail_status",
    });
    blocks = rowObjects(found, 10);
  }
  return {
    status: "ok",
    accountId: input.accountId,
    emailCount: emails.length,
    truncated: messages.truncated || messages.rows.length > MAIL_STATUS_MAX_MESSAGES,
    emails,
    blocks,
    note: emails.length === 0
      ? (input.mode === "customer"
        ? "No email to this address was found for this account. Ask them to check the spelling, or offer to pass it to the team."
        : "No email to this address was found. Check the spelling, or that it is the address on the account.")
      : "Newest first. Never repeat the address back in full and never paste raw rows; explain the status and reason in plain words.",
  };
}
