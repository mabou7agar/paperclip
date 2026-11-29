/**
 * Read-only SQL guard for agent-written queries against an external MySQL
 * database (one central database plus one database per tenant). A query must
 * be one SELECT (or WITH ... SELECT) statement that stays inside the database
 * it targets: no writes, locks, comments, delays, files, variables, database
 * switches, server schemas or other databases. The database sidecar applies
 * the same rules again (osarh-db-sidecar/src/guard.js); keep them in step.
 */
export const SQL_SYSTEM_SCHEMAS = ["information_schema", "mysql", "performance_schema", "sys"] as const;
export const MAX_SQL_CHARS = 5000;

export type SqlGuardCode =
  | "sql_invalid"
  | "sql_size"
  | "sql_not_select"
  | "sql_unsafe"
  | "sql_switching"
  | "sql_introspection"
  | "sql_system_schema"
  | "sql_other_database";

export class SqlGuardError extends Error {
  constructor(readonly code: SqlGuardCode, message: string) {
    super(message);
    this.name = "SqlGuardError";
  }
}

const UNSAFE = /(?:;|--|#|\/\*|\*\/|\b(?:insert|update|delete|replace|alter|drop|truncate|create|rename|grant|revoke|call|execute|prepare|deallocate|do|handler|load|outfile|dumpfile|sleep|benchmark|get_lock|release_lock|load_file|sys_eval|sys_exec|lock|unlock|kill|flush|reset|purge|install|uninstall|shutdown)\b|\bfor\s+(?:update|share)\b|\block\s+in\s+share\b)/i;
const SWITCHING = /\b(?:use|into|show|describe|explain|set)\b/i;
// Session and server introspection: user and system variables (@x, @@x) and the
// functions that name the account, server or connection.
const INTROSPECTION = /@|\b(?:user|version|database|schema|connection_id|last_insert_id|row_count|found_rows|uuid_short)\s*\(|\b(?:current_user|session_user|system_user|current_role)\b/i;
// MySQL allows unquoted identifiers that start with a digit (tenant names are
// hex), so a qualifier is any word with at least one non-digit.
const QUALIFIED = /(?<![\w$.`])(?:`([^`]+)`|([\w$]*[A-Za-z_$][\w$]*))\s*\.\s*(?:`[^`]+`|[\w$]+|\*)/g;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Check one statement for `database`. `isOtherDatabase(name)` says whether a
 * qualifier names another database the account could reach. Returns the
 * statement without a trailing semicolon.
 */
export function assertReadOnlyScopedSql(
  sql: unknown,
  options: { database: string; isOtherDatabase?: (name: string) => boolean },
): string {
  if (typeof sql !== "string") throw new SqlGuardError("sql_invalid", "The query must be text.");
  let query = sql.trim();
  if (query.endsWith(";")) query = query.slice(0, -1).trimEnd();
  if (!query || query.length > MAX_SQL_CHARS)
    throw new SqlGuardError("sql_size", "The query is empty or longer than the size limit.");
  if (!/^(?:select|with)\b/i.test(query))
    throw new SqlGuardError("sql_not_select", "Only a single SELECT (or WITH ... SELECT) statement is allowed.");
  if (/^with\b/i.test(query) && !/\)\s*select\b/i.test(query))
    throw new SqlGuardError("sql_not_select", "A WITH query must end in a SELECT.");
  if (UNSAFE.test(query))
    throw new SqlGuardError("sql_unsafe", "The query contains a construct that is not allowed (writes, locks, comments, delays, files or a second statement).");
  if (SWITCHING.test(query))
    throw new SqlGuardError("sql_switching", "The query may not switch databases, write into variables or inspect server state.");
  if (INTROSPECTION.test(query))
    throw new SqlGuardError("sql_introspection", "The query may not read variables or the account, server or connection details.");
  for (const schema of SQL_SYSTEM_SCHEMAS) {
    if (new RegExp(`(?<![\\w$])\`?${escapeRegExp(schema)}\`?(?![\\w$])`, "i").test(query))
      throw new SqlGuardError("sql_system_schema", `The query may not read the ${schema} schema; ask for the schema instead.`);
  }
  const target = options.database.toLowerCase();
  const isOther = options.isOtherDatabase ?? (() => false);
  for (const match of query.matchAll(QUALIFIED)) {
    const qualifier = String(match[1] ?? match[2] ?? "").toLowerCase();
    if (qualifier && qualifier !== target && isOther(qualifier))
      throw new SqlGuardError("sql_other_database", "The query may only read the database it targets.");
  }
  return query;
}

/** Wrap a checked statement so the server returns at most `maxRows + 1` rows (the extra row marks truncation). */
export function boundedSql(query: string, maxRows: number): string {
  const limit = Math.max(1, Math.min(50, Math.trunc(maxRows))) + 1;
  return `SELECT * FROM (${query}) AS bounded_rows LIMIT ${limit}`;
}

/**
 * A stable fingerprint for audit: literals and numbers replaced, whitespace
 * collapsed, hashed. Never contains values from the query.
 */
export function sqlFingerprintText(query: string): string {
  return query
    .replace(/'(?:[^'\\]|\\.)*'/g, "?")
    .replace(/"(?:[^"\\]|\\.)*"/g, "?")
    .replace(/\b\d+(?:\.\d+)?\b/g, "?")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}
