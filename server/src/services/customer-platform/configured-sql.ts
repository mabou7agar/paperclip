import { unprocessable } from "../../errors.js";
import { SqlGuardError, assertReadOnlyScopedSql } from "./sql-guard.js";

/**
 * SQL an admin saves in company settings (owner lookup, tenant lookup, info
 * topics). It runs with the account id as its only parameter, so it must pass
 * the same read-only guard as any agent query and carry the expected number
 * of `?` placeholders. The database it targets is chosen at run time, where
 * the guard runs again with that database's name.
 */
export const MAX_CONFIGURED_SQL_CHARS = 5000;

/** `?` placeholders outside quoted strings and identifiers. */
export function placeholderCount(sql: string): number {
  const stripped = sql
    .replace(/'(?:[^'\\]|\\.|'')*'/g, "''")
    .replace(/"(?:[^"\\]|\\.)*"/g, "\"\"")
    .replace(/`[^`]*`/g, "``");
  return (stripped.match(/\?/g) ?? []).length;
}

/**
 * Check saved SQL and return it trimmed (without a trailing semicolon).
 * placeholders "one": exactly one `?`; "at_most_one": zero or one.
 */
export function assertConfiguredSql(sql: unknown, options: { label: string; placeholders: "one" | "at_most_one" | "one_to_four" }): string {
  if (typeof sql !== "string" || !sql.trim()) throw unprocessable(`${options.label} is required`);
  let checked: string;
  try {
    checked = assertReadOnlyScopedSql(sql, { database: "configured" });
  } catch (error) {
    if (error instanceof SqlGuardError) throw unprocessable(`${options.label}: ${error.message}`);
    throw error;
  }
  const count = placeholderCount(checked);
  if (options.placeholders === "one" && count !== 1)
    throw unprocessable(`${options.label} must contain exactly one ? (the account id)`);
  if (options.placeholders === "at_most_one" && count > 1)
    throw unprocessable(`${options.label} may contain at most one ? (the account id)`);
  if (options.placeholders === "one_to_four" && (count < 1 || count > 4))
    throw unprocessable(`${options.label} must contain one to four ? (each one is the search text)`);
  return checked;
}

/** A search text for LIKE: trimmed, one line, wildcards escaped, wrapped in %…%; null when unusable. */
export function likeSearchTerm(value: unknown): string | null {
  const text = typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim() : "";
  if (text.length < 2 || text.length > 80) return null;
  return `%${text.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
}

/** Every `?` of a search lookup gets the same search text. */
export function searchParams(sql: string, term: string): string[] {
  return Array.from({ length: placeholderCount(sql) }, () => term);
}

/** The parameters for saved SQL: the account id when it has a `?`, else none. */
export function accountParams(sql: string, accountId: string): number[] {
  return placeholderCount(sql) > 0 ? [Number(accountId)] : [];
}
