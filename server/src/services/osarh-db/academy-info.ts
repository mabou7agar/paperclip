import type { OsarhDbCell } from "./sidecar-client.js";
import type { OsarhQueryActor, OsarhQueryAnswer, OsarhQueryService } from "./queries.js";

/**
 * Fixed questions about one academy, answered with parameterised queries that
 * Paperclip owns (the model writes no SQL). Tables come from OSARH's code
 * (osarh-pro, branch production):
 *   status:       central websites (status 1 = active, deleted_at) + hostnames (fqdn, is_default, status)
 *   subscription: central website_package (start, end, status 1 = paid, is_trial, price_period) + packages.title
 *   features:     central website_package can_* flags of the current subscription, and tenant
 *                 settings key 'apps' -> unifonic {active, app_id, sender} (SMS; only set/unset is read)
 * Anything that cannot be determined is "unknown", never a guess. Each query
 * carries its own LIMIT so the order survives the outer row-cap wrapper (MySQL
 * may drop ORDER BY in a derived table without one).
 */
export const ACADEMY_INFO_QUESTIONS = ["features", "subscription", "status"] as const;
export type AcademyInfoQuestion = (typeof ACADEMY_INFO_QUESTIONS)[number];

export const UNKNOWN = "unknown" as const;
type Unknown = typeof UNKNOWN;

export const ACADEMY_INFO_SQL = {
  status:
    "SELECT w.status AS academy_status, w.deleted_at IS NOT NULL AS academy_deleted, h.fqdn AS domain, h.is_default AS is_default, h.status AS domain_status " +
    "FROM websites w LEFT JOIN hostnames h ON h.website_id = w.id AND h.deleted_at IS NULL WHERE w.id = ? ORDER BY h.is_default DESC, h.id ASC LIMIT 20",
  subscription:
    "SELECT p.title AS plan_title, wp.status AS paid, wp.is_trial AS is_trial, wp.start AS start_date, wp.`end` AS end_date, wp.price_period AS price_period, " +
    "(wp.`end` >= CURDATE() AND wp.status = 1) AS is_current FROM website_package wp JOIN packages p ON p.id = wp.package_id " +
    "WHERE wp.website_id = ? AND wp.deleted_at IS NULL ORDER BY is_current DESC, wp.created_at DESC, wp.id DESC LIMIT 1",
  packageFeatures:
    "SELECT wp.* FROM website_package wp WHERE wp.website_id = ? AND wp.deleted_at IS NULL AND wp.status = 1 AND wp.`end` >= CURDATE() " +
    "ORDER BY wp.created_at DESC, wp.id DESC LIMIT 1",
  smsSettings:
    "SELECT JSON_UNQUOTE(JSON_EXTRACT(val, '$.unifonic.active')) AS sms_active, " +
    "COALESCE(JSON_UNQUOTE(JSON_EXTRACT(val, '$.unifonic.app_id')), '') <> '' AS sms_account_present, " +
    "COALESCE(JSON_UNQUOTE(JSON_EXTRACT(val, '$.unifonic.sender')), '') <> '' AS sms_sender_present " +
    "FROM settings WHERE `key` = 'apps' LIMIT 1",
} as const;

/** Package columns that are feature switches or plan limits; prices and order ids are never returned. */
const FEATURE_COLUMN = /^(?:can_[a-z0-9_]+)$/;
const LIMIT_COLUMNS = new Set(["users_count", "courses_count", "disk_space", "domains_counts"]);

function truthy(value: OsarhDbCell): boolean | Unknown {
  if (value === null || value === undefined) return UNKNOWN;
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  const text = String(value).trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(text)) return true;
  if (["0", "false", "no", "off", ""].includes(text)) return false;
  return UNKNOWN;
}

function record(answer: OsarhQueryAnswer, rowIndex = 0): Record<string, OsarhDbCell> | null {
  const row = answer.rows[rowIndex];
  if (!row) return null;
  return Object.fromEntries(answer.columns.map((column, index) => [column, row[index] ?? null]));
}

function planTitle(value: OsarhDbCell): { en: string | null; ar: string | null } | Unknown {
  if (typeof value !== "string" || !value.trim()) return UNKNOWN;
  try {
    const parsed = JSON.parse(value) as Record<string, unknown>;
    if (parsed && typeof parsed === "object") {
      const en = typeof parsed.en === "string" ? parsed.en : null;
      const ar = typeof parsed.ar === "string" ? parsed.ar : null;
      if (en || ar) return { en, ar };
    }
  } catch {
    // A plain string title.
  }
  return { en: value.slice(0, 200), ar: null };
}

function dateOnly(value: OsarhDbCell): string | Unknown {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}/.test(value)) return UNKNOWN;
  return value.slice(0, 10);
}

export function statusAnswer(answer: OsarhQueryAnswer) {
  const first = record(answer);
  if (!first) return { academy: UNKNOWN, domains: [] as Array<{ domain: string; default: boolean | Unknown; active: boolean | Unknown }> };
  const deleted = truthy(first.academy_deleted);
  const active = truthy(first.academy_status);
  const academy = deleted === true ? "deleted" : active === true ? "active" : active === false ? "disabled" : UNKNOWN;
  const domains = answer.rows
    .map((_, index) => record(answer, index)!)
    .filter((row) => typeof row.domain === "string" && row.domain)
    .map((row) => ({ domain: String(row.domain), default: truthy(row.is_default), active: truthy(row.domain_status) }));
  return { academy, domains };
}

export function subscriptionAnswer(answer: OsarhQueryAnswer) {
  const row = record(answer);
  if (!row) return { plan: UNKNOWN, status: UNKNOWN, trial: UNKNOWN, startDate: UNKNOWN, endDate: UNKNOWN, billingPeriod: UNKNOWN };
  const current = truthy(row.is_current);
  const paid = truthy(row.paid);
  return {
    plan: planTitle(row.plan_title),
    status: current === true ? "active" : current === false ? (paid === false ? "unpaid" : "expired") : UNKNOWN,
    trial: truthy(row.is_trial),
    startDate: dateOnly(row.start_date),
    endDate: dateOnly(row.end_date),
    billingPeriod: typeof row.price_period === "string" && row.price_period ? row.price_period.slice(0, 32) : UNKNOWN,
  };
}

export function featuresAnswer(packageAnswer: OsarhQueryAnswer | null, smsAnswer: OsarhQueryAnswer | null) {
  const pkg = packageAnswer ? record(packageAnswer) : null;
  const modules: Record<string, boolean | Unknown> = {};
  const limits: Record<string, OsarhDbCell> = {};
  if (pkg) {
    for (const [column, value] of Object.entries(pkg)) {
      if (FEATURE_COLUMN.test(column)) modules[column] = truthy(value);
      else if (LIMIT_COLUMNS.has(column)) limits[column] = typeof value === "number" || typeof value === "string" ? value : null;
    }
  }
  const sms = smsAnswer ? record(smsAnswer) : null;
  let smsEnabled: boolean | Unknown = UNKNOWN;
  if (smsAnswer && !sms) smsEnabled = false; // the academy never saved integration settings
  if (sms) {
    const active = truthy(sms.sms_active);
    const account = truthy(sms.sms_account_present);
    const sender = truthy(sms.sms_sender_present);
    if (active === false) smsEnabled = false;
    else if (active === true && account === true && sender === true) smsEnabled = true;
    else if (active === true && (account === false || sender === false)) smsEnabled = false;
  }
  return {
    modules: pkg ? modules : UNKNOWN,
    limits: pkg ? limits : UNKNOWN,
    sms: {
      enabled: smsEnabled,
      // Unifonic is the only SMS integration the platform offers.
      provider: smsEnabled === true ? "Unifonic" : smsEnabled === false ? null : UNKNOWN,
    },
  };
}

/** The answer when no academy data source is set: every value "unknown", never a guess. */
export function unknownAcademyAnswer(question: AcademyInfoQuestion, academyId: string): Record<string, unknown> {
  const empty: OsarhQueryAnswer = { columns: [], rows: [], rowCount: 0, truncated: false, maskedColumns: [], durationMs: 0 };
  if (question === "status") return { question, academyId, ...statusAnswer(empty) };
  if (question === "subscription") return { question, academyId, ...subscriptionAnswer(empty) };
  return { question, academyId, ...featuresAnswer(null, null) };
}

export async function answerAcademyQuestion(
  queries: OsarhQueryService,
  input: { companyId: string; databaseId: string; actor: OsarhQueryActor; academyId: string; question: AcademyInfoQuestion; tool: string },
): Promise<Record<string, unknown>> {
  const common = { companyId: input.companyId, databaseId: input.databaseId, actor: input.actor, academyId: input.academyId, tool: input.tool, question: input.question, maxQueriesPerRun: 20 };
  const academyParam = [Number(input.academyId)];
  if (input.question === "status") {
    const answer = await queries.run({ ...common, scope: "central", sql: ACADEMY_INFO_SQL.status, params: academyParam, unmaskedColumns: ["domain"] });
    return { question: "status", academyId: input.academyId, ...statusAnswer(answer) };
  }
  if (input.question === "subscription") {
    const answer = await queries.run({ ...common, scope: "central", sql: ACADEMY_INFO_SQL.subscription, params: academyParam });
    return { question: "subscription", academyId: input.academyId, ...subscriptionAnswer(answer) };
  }
  const packageAnswer = await queries.run({ ...common, scope: "central", sql: ACADEMY_INFO_SQL.packageFeatures, params: academyParam }).catch(() => null);
  const smsAnswer = await queries.run({ ...common, scope: "tenant", sql: ACADEMY_INFO_SQL.smsSettings, params: [] }).catch(() => null);
  return { question: "features", academyId: input.academyId, ...featuresAnswer(packageAnswer, smsAnswer) };
}
