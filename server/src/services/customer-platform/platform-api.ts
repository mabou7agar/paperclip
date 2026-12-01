import { createHmac } from "node:crypto";
import { eq } from "drizzle-orm";
import { companyPlatformApiConnections, type Db, type PlatformApiProfile } from "@paperclipai/db";
import { unprocessable } from "../../errors.js";
import { logActivity } from "../activity-log.js";
import { normalizeAccountId, CustomerDbQueryError } from "./queries.js";
import { secretFields, type SecretFields } from "./secret-fields.js";
import { DEFAULT_ACADEMY_COUNTRY_CODE, normalizeCountryCode } from "./phone-numbers.js";
import { assertConfiguredSql } from "./configured-sql.js";

/**
 * The company's customer platform API (server to server) behind the customer
 * account_action tool. Every platform-specific value comes from the company's
 * profile (see PlatformProfile); the contract shape is fixed:
 *
 *   GET  {base}{settingsPath with {accountId}}
 *        -> { websiteId?, settings: { <id>: { value, available, note? } } }
 *   POST {base}{settingsPath with {accountId}}
 *        { setting, value, requestId, actor: { source, managerId, phone } }
 *        -> { setting, previous, value, changed, sideEffects: [{ key, from, to, note }], auditId }
 *   Errors: { error: <code>, message }; the platform's message is never relayed.
 *
 * Every request carries:
 *   Authorization: Bearer <token>
 *   <timestampHeader>: unix seconds
 *   <signatureHeader>: v1=<hex HMAC-SHA256(signingSecret, "v1\n"+METHOD+"\n"+path(with query)+"\n"+timestamp+"\n"+rawBody)>
 * where rawBody is the exact bytes sent (empty for GET). Requests never follow
 * a redirect, so the token cannot leave for another origin.
 *
 * The token and the signing secret are company secrets: never returned,
 * logged or put in an error.
 */

export interface LocalizedText {
  en: string;
  ar: string;
}

export interface PlatformAction {
  id: string;
  label: LocalizedText;
  warnings?: { on?: LocalizedText; off?: LocalizedText };
}

export interface InfoTopicQuery {
  name: string;
  scope: "central" | "tenant";
  sql: string;
}

export interface InfoTopic {
  id: string;
  description: string;
  queries: InfoTopicQuery[];
}

/** A company's platform profile with every key filled in. */
export interface PlatformProfile {
  settingsPath: string | null;
  timestampHeader: string;
  signatureHeader: string;
  actorSource: string;
  accountNoun: LocalizedText;
  actions: PlatformAction[];
  ownerLookupSql: string | null;
  infoTopics: InfoTopic[];
  accountLookupSql: string | null;
  staffApproval: { enabled: boolean; roles: string[] };
  /** Plan upgrades from chat; off until the company turns them on. */
  planChanges: PlanChangesSettings;
  /** Email delivery lookup (mail_status); null means not set up. */
  mailLookup: MailLookupSettings | null;
}

/**
 * Saved SQL for the mail_status tool, run on the central database with the
 * address fingerprint (sha256 of the trimmed, lower-cased address) so no
 * address is ever sent to the database or shown.
 * messagesSql: the first ? is the fingerprint, every later ? the account id (null when none was given).
 * blocksSql: every ? is the fingerprint.
 */
export interface MailLookupSettings {
  messagesSql: string;
  blocksSql: string | null;
}

export interface PlanChangesSettings {
  enabled: boolean;
  /** Path template with {accountId} the plan endpoints hang off; null means the settings path's parent. */
  basePath: string | null;
}

export const MAX_STAFF_ROLES = 10;
export const STAFF_ROLE = /^[a-z][a-z0-9_-]{0,31}$/;
export const MAX_PLATFORM_ACTIONS = 30;
export const MAX_INFO_TOPICS = 12;
export const MAX_INFO_TOPIC_QUERIES = 4;
export const ACTION_ID = /^[a-z][a-z0-9_]{1,63}$/;
export const INFO_TOPIC_ID = /^[a-z][a-z0-9_]{1,31}$/;
const QUERY_NAME = /^[a-z][a-z0-9_]{0,31}$/;
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,64}$/;
const ACTOR_SOURCE = /^[A-Za-z0-9._-]{1,64}$/;
const RESERVED_HEADERS = new Set(["authorization", "accept", "content-type", "content-length", "host", "connection", "transfer-encoding", "cookie"]);
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

/** Generic defaults: no settings path and no actions (account actions off), neutral wording. */
export const DEFAULT_PLATFORM_PROFILE: PlatformProfile = Object.freeze({
  settingsPath: null,
  timestampHeader: "X-Signature-Timestamp",
  signatureHeader: "X-Signature",
  actorSource: "paperclip-chat",
  accountNoun: { en: "account", ar: "الحساب" },
  actions: [],
  ownerLookupSql: null,
  infoTopics: [],
  accountLookupSql: null,
  staffApproval: { enabled: false, roles: ["owner"] },
  planChanges: { enabled: false, basePath: null },
  mailLookup: null,
}) as PlatformProfile;

function localized(value: unknown): LocalizedText | null {
  const raw = value as { en?: unknown; ar?: unknown } | null;
  if (!raw || typeof raw !== "object" || typeof raw.en !== "string" || typeof raw.ar !== "string") return null;
  return { en: raw.en, ar: raw.ar };
}

/**
 * The stored profile with defaults for missing keys. Stored values were
 * checked on save (or written by a migration), so this only fills gaps and
 * drops malformed entries.
 */
export function resolvePlatformProfile(raw: PlatformApiProfile | null | undefined): PlatformProfile {
  const stored = (raw && typeof raw === "object" ? raw : {}) as PlatformApiProfile;
  const actions = Array.isArray(stored.actions)
    ? stored.actions.flatMap((action) => {
        const label = localized(action?.label);
        if (!action || typeof action.id !== "string" || !ACTION_ID.test(action.id) || !label) return [];
        const on = localized(action.warnings?.on);
        const off = localized(action.warnings?.off);
        return [{ id: action.id, label, ...(on || off ? { warnings: { ...(on ? { on } : {}), ...(off ? { off } : {}) } } : {}) }];
      }).slice(0, MAX_PLATFORM_ACTIONS)
    : [];
  const infoTopics = Array.isArray(stored.infoTopics)
    ? stored.infoTopics.flatMap((topic) => {
        if (!topic || typeof topic.id !== "string" || !INFO_TOPIC_ID.test(topic.id) || !Array.isArray(topic.queries)) return [];
        const queries = topic.queries.filter((query): query is InfoTopicQuery =>
          Boolean(query) && typeof query.name === "string" && typeof query.sql === "string" && (query.scope === "central" || query.scope === "tenant"));
        return queries.length ? [{ id: topic.id, description: typeof topic.description === "string" ? topic.description : "", queries: queries.slice(0, MAX_INFO_TOPIC_QUERIES) }] : [];
      }).slice(0, MAX_INFO_TOPICS)
    : [];
  return {
    settingsPath: typeof stored.settingsPath === "string" && stored.settingsPath ? stored.settingsPath : null,
    timestampHeader: typeof stored.timestampHeader === "string" && HEADER_NAME.test(stored.timestampHeader) ? stored.timestampHeader : DEFAULT_PLATFORM_PROFILE.timestampHeader,
    signatureHeader: typeof stored.signatureHeader === "string" && HEADER_NAME.test(stored.signatureHeader) ? stored.signatureHeader : DEFAULT_PLATFORM_PROFILE.signatureHeader,
    actorSource: typeof stored.actorSource === "string" && ACTOR_SOURCE.test(stored.actorSource) ? stored.actorSource : DEFAULT_PLATFORM_PROFILE.actorSource,
    accountNoun: localized(stored.accountNoun) ?? DEFAULT_PLATFORM_PROFILE.accountNoun,
    actions,
    ownerLookupSql: typeof stored.ownerLookupSql === "string" && stored.ownerLookupSql.trim() ? stored.ownerLookupSql : null,
    infoTopics,
    accountLookupSql: typeof stored.accountLookupSql === "string" && stored.accountLookupSql.trim() ? stored.accountLookupSql : null,
    staffApproval: resolveStaffApproval(stored.staffApproval),
    planChanges: resolvePlanChanges(stored.planChanges),
    mailLookup: resolveMailLookup(stored.mailLookup),
  };
}

function resolveMailLookup(raw: unknown): MailLookupSettings | null {
  const value = raw as { messagesSql?: unknown; blocksSql?: unknown } | null | undefined;
  if (!value || typeof value.messagesSql !== "string" || !value.messagesSql.trim()) return null;
  return { messagesSql: value.messagesSql, blocksSql: typeof value.blocksSql === "string" && value.blocksSql.trim() ? value.blocksSql : null };
}

function normalizeMailLookup(input: { messagesSql?: unknown; blocksSql?: unknown }): MailLookupSettings | null {
  const messages = typeof input.messagesSql === "string" ? input.messagesSql.trim() : "";
  if (!messages) return null;
  const blocks = typeof input.blocksSql === "string" ? input.blocksSql.trim() : "";
  return {
    messagesSql: assertConfiguredSql(messages, { label: "Mail messages SQL", placeholders: "one_to_four" }),
    blocksSql: blocks ? assertConfiguredSql(blocks, { label: "Mail blocks SQL", placeholders: "one_to_four" }) : null,
  };
}

function resolvePlanChanges(raw: unknown): PlanChangesSettings {
  const value = raw as { enabled?: unknown; basePath?: unknown } | null | undefined;
  let basePath: string | null = null;
  if (typeof value?.basePath === "string" && value.basePath) {
    try {
      basePath = normalizePathTemplate(value.basePath, "The plan base path");
    } catch {
      basePath = null;
    }
  }
  return { enabled: value?.enabled === true, basePath };
}

/** Plan change settings from a save: enabled, and an optional base path template. */
export function normalizePlanChanges(input: unknown): PlanChangesSettings {
  const value = input as { enabled?: unknown; basePath?: unknown } | null;
  if (!value || typeof value !== "object") throw unprocessable("Plan changes need enabled (and optionally basePath)");
  if (typeof value.enabled !== "boolean") throw unprocessable("Plan changes: enabled must be true or false");
  const basePath = value.basePath === undefined || value.basePath === null || (typeof value.basePath === "string" && !value.basePath.trim())
    ? null
    : normalizePathTemplate(value.basePath, "The plan base path", "/api/accounts/{accountId}");
  return { enabled: value.enabled, basePath: basePath ? basePath.replace(/\/+$/, "") : null };
}

function resolveStaffApproval(raw: unknown): PlatformProfile["staffApproval"] {
  const value = raw as { enabled?: unknown; roles?: unknown } | null | undefined;
  const roles = Array.isArray(value?.roles)
    ? [...new Set(value.roles.filter((role): role is string => typeof role === "string" && STAFF_ROLE.test(role)))].slice(0, MAX_STAFF_ROLES)
    : [...DEFAULT_PLATFORM_PROFILE.staffApproval.roles];
  return { enabled: value?.enabled === true && roles.length > 0, roles };
}

/** Staff approval settings from a save: a boolean and a list of company roles. */
export function normalizeStaffApproval(input: unknown): PlatformProfile["staffApproval"] {
  const value = input as { enabled?: unknown; roles?: unknown } | null;
  if (!value || typeof value !== "object") throw unprocessable("Staff approval needs enabled and roles");
  if (typeof value.enabled !== "boolean") throw unprocessable("Staff approval: enabled must be true or false");
  if (!Array.isArray(value.roles)) throw unprocessable("Staff approval: roles must be a list");
  if (value.roles.length > MAX_STAFF_ROLES) throw unprocessable(`Staff approval: at most ${MAX_STAFF_ROLES} roles`);
  const roles: string[] = [];
  for (const raw of value.roles) {
    const role = typeof raw === "string" ? raw.trim() : "";
    if (!STAFF_ROLE.test(role)) throw unprocessable("Staff approval: each role must be lower case letters, digits, _ or - (at most 32)");
    if (!roles.includes(role)) roles.push(role);
  }
  if (value.enabled && roles.length === 0) throw unprocessable("Staff approval needs at least one role when it is on");
  return { enabled: value.enabled, roles };
}

/** Profile fields a save may change; absent keys keep the current value. */
export interface PlatformProfileInput {
  settingsPath?: string | null;
  timestampHeader?: string | null;
  signatureHeader?: string | null;
  actorSource?: string | null;
  accountNoun?: LocalizedText | null;
  actions?: PlatformAction[] | null;
  ownerLookupSql?: string | null;
  infoTopics?: InfoTopic[] | null;
  accountLookupSql?: string | null;
  staffApproval?: { enabled: boolean; roles: string[] } | null;
  planChanges?: { enabled: boolean; basePath?: string | null } | null;
  mailLookup?: { messagesSql?: string | null; blocksSql?: string | null } | null;
}

function text(value: unknown, label: string, max: number): string {
  const result = typeof value === "string" ? value.trim() : "";
  if (!result) throw unprocessable(`${label} is required`);
  if (result.length > max) throw unprocessable(`${label} must be at most ${max} characters`);
  if (CONTROL_CHARS.test(result)) throw unprocessable(`${label} must be plain text on one line`);
  return result;
}

function localizedInput(value: unknown, label: string, max: number): LocalizedText {
  const raw = value as { en?: unknown; ar?: unknown } | null;
  if (!raw || typeof raw !== "object") throw unprocessable(`${label} needs English and Arabic text`);
  return { en: text(raw.en, `${label} (English)`, max), ar: text(raw.ar, `${label} (Arabic)`, max) };
}

/** Path template: starts with "/", contains {accountId} once, no query, fragment, "..", "//" or other braces. */
export function normalizeSettingsPath(input: unknown): string {
  return normalizePathTemplate(input, "The settings path", "/api/accounts/{accountId}/settings");
}

function normalizePathTemplate(input: unknown, label: string, example = "/api/accounts/{accountId}"): string {
  const path = typeof input === "string" ? input.trim() : "";
  if (!path) throw unprocessable(`Enter ${label.replace(/^The /, "the ")}, for example ${example}`);
  if (path.length > 300) throw unprocessable(`${label} must be at most 300 characters`);
  if (!path.startsWith("/")) throw unprocessable(`${label} must start with /`);
  if (path.includes("?") || path.includes("#")) throw unprocessable(`${label} must not contain a query or fragment`);
  if (path.includes("//") || path.split("/").some((segment) => segment === "..")) throw unprocessable(`${label} must not contain // or ..`);
  if (!/^\/[A-Za-z0-9._~%/{}-]*$/.test(path)) throw unprocessable(`${label} may contain only letters, digits, / . _ ~ % - and {accountId}`);
  if (path.split("{accountId}").length !== 2) throw unprocessable(`${label} must contain {accountId} exactly once`);
  if (/[{}]/.test(path.replace("{accountId}", ""))) throw unprocessable(`${label} may contain no placeholder other than {accountId}`);
  return path;
}

function headerName(value: unknown, label: string): string {
  const name = typeof value === "string" ? value.trim() : "";
  if (!HEADER_NAME.test(name)) throw unprocessable(`${label} must be a header name (letters, digits and - only, at most 64)`);
  if (RESERVED_HEADERS.has(name.toLowerCase())) throw unprocessable(`${label} cannot be ${name}`);
  return name;
}

export function normalizePlatformActions(input: unknown): PlatformAction[] {
  if (!Array.isArray(input)) throw unprocessable("Actions must be a list");
  if (input.length > MAX_PLATFORM_ACTIONS) throw unprocessable(`At most ${MAX_PLATFORM_ACTIONS} actions`);
  const seen = new Set<string>();
  return input.map((raw, index) => {
    const action = raw as { id?: unknown; label?: unknown; warnings?: { on?: unknown; off?: unknown } | null } | null;
    const id = typeof action?.id === "string" ? action.id.trim() : "";
    if (!ACTION_ID.test(id)) throw unprocessable(`Action ${index + 1}: the id must be lower case letters, digits and _ (2 to 64, starting with a letter)`);
    if (seen.has(id)) throw unprocessable(`Action id ${id} is used twice`);
    seen.add(id);
    const label = localizedInput(action?.label, `Action ${id} label`, 200);
    const warnings = action?.warnings && typeof action.warnings === "object" ? action.warnings : null;
    const hasText = (value: unknown) => {
      const item = value as { en?: unknown; ar?: unknown } | null | undefined;
      return Boolean(item && ((typeof item.en === "string" && item.en.trim()) || (typeof item.ar === "string" && item.ar.trim())));
    };
    const on = warnings && hasText(warnings.on) ? localizedInput(warnings.on, `Action ${id} warning when turned on`, 500) : null;
    const off = warnings && hasText(warnings.off) ? localizedInput(warnings.off, `Action ${id} warning when turned off`, 500) : null;
    return { id, label, ...(on || off ? { warnings: { ...(on ? { on } : {}), ...(off ? { off } : {}) } } : {}) };
  });
}

export function normalizeInfoTopics(input: unknown): InfoTopic[] {
  if (!Array.isArray(input)) throw unprocessable("Info topics must be a list");
  if (input.length > MAX_INFO_TOPICS) throw unprocessable(`At most ${MAX_INFO_TOPICS} info topics`);
  const seen = new Set<string>();
  return input.map((raw, index) => {
    const topic = raw as { id?: unknown; description?: unknown; queries?: unknown } | null;
    const id = typeof topic?.id === "string" ? topic.id.trim() : "";
    if (!INFO_TOPIC_ID.test(id)) throw unprocessable(`Info topic ${index + 1}: the id must be lower case letters, digits and _ (2 to 32, starting with a letter)`);
    if (seen.has(id)) throw unprocessable(`Info topic id ${id} is used twice`);
    seen.add(id);
    const description = text(topic?.description, `Info topic ${id} description`, 200);
    if (!Array.isArray(topic?.queries) || topic.queries.length === 0) throw unprocessable(`Info topic ${id} needs at least one query`);
    if (topic.queries.length > MAX_INFO_TOPIC_QUERIES) throw unprocessable(`Info topic ${id} may have at most ${MAX_INFO_TOPIC_QUERIES} queries`);
    const names = new Set<string>();
    const queries = (topic.queries as unknown[]).map((rawQuery, queryIndex) => {
      const query = rawQuery as { name?: unknown; scope?: unknown; sql?: unknown } | null;
      const name = typeof query?.name === "string" && query.name.trim() ? query.name.trim() : `query_${queryIndex + 1}`;
      if (!QUERY_NAME.test(name)) throw unprocessable(`Info topic ${id}: query names must be lower case letters, digits and _`);
      if (names.has(name)) throw unprocessable(`Info topic ${id}: query name ${name} is used twice`);
      names.add(name);
      if (query?.scope !== "central" && query?.scope !== "tenant") throw unprocessable(`Info topic ${id}: query ${name} scope must be central or tenant`);
      const sql = assertConfiguredSql(query.sql, { label: `Info topic ${id} query ${name}`, placeholders: "at_most_one" });
      return { name, scope: query.scope, sql } satisfies InfoTopicQuery;
    });
    return { id, description, queries };
  });
}

/** Apply a save's profile fields to the current profile, checking each one. */
export function normalizePlatformProfile(input: PlatformProfileInput, current: PlatformProfile): PlatformProfile {
  const next: PlatformProfile = { ...current };
  next.settingsPath = normalizeSettingsPath(input.settingsPath === undefined ? current.settingsPath : input.settingsPath);
  if (input.timestampHeader !== undefined)
    next.timestampHeader = input.timestampHeader ? headerName(input.timestampHeader, "Timestamp header") : DEFAULT_PLATFORM_PROFILE.timestampHeader;
  if (input.signatureHeader !== undefined)
    next.signatureHeader = input.signatureHeader ? headerName(input.signatureHeader, "Signature header") : DEFAULT_PLATFORM_PROFILE.signatureHeader;
  if (next.timestampHeader.toLowerCase() === next.signatureHeader.toLowerCase()) throw unprocessable("The timestamp and signature headers must differ");
  if (input.actorSource !== undefined) {
    const source = typeof input.actorSource === "string" ? input.actorSource.trim() : "";
    if (source && !ACTOR_SOURCE.test(source)) throw unprocessable("The actor source must be letters, digits, . _ or - (at most 64)");
    next.actorSource = source || DEFAULT_PLATFORM_PROFILE.actorSource;
  }
  if (input.accountNoun !== undefined)
    next.accountNoun = input.accountNoun ? localizedInput(input.accountNoun, "Account noun", 40) : DEFAULT_PLATFORM_PROFILE.accountNoun;
  if (input.actions !== undefined) next.actions = input.actions ? normalizePlatformActions(input.actions) : [];
  if (input.ownerLookupSql !== undefined)
    next.ownerLookupSql = input.ownerLookupSql && input.ownerLookupSql.trim()
      ? assertConfiguredSql(input.ownerLookupSql, { label: "Owner lookup SQL", placeholders: "one" })
      : null;
  if (input.infoTopics !== undefined) next.infoTopics = input.infoTopics ? normalizeInfoTopics(input.infoTopics) : [];
  if (input.accountLookupSql !== undefined)
    next.accountLookupSql = input.accountLookupSql && input.accountLookupSql.trim()
      ? assertConfiguredSql(input.accountLookupSql, { label: "Account lookup SQL", placeholders: "one_to_four" })
      : null;
  if (input.staffApproval !== undefined)
    next.staffApproval = input.staffApproval ? normalizeStaffApproval(input.staffApproval) : { ...DEFAULT_PLATFORM_PROFILE.staffApproval, roles: [...DEFAULT_PLATFORM_PROFILE.staffApproval.roles] };
  if (input.planChanges !== undefined)
    next.planChanges = input.planChanges ? normalizePlanChanges(input.planChanges) : { ...DEFAULT_PLATFORM_PROFILE.planChanges };
  if (input.mailLookup !== undefined) next.mailLookup = input.mailLookup ? normalizeMailLookup(input.mailLookup) : null;
  return next;
}

/** The settings path for one account. */
export function settingsPathFor(profile: Pick<PlatformProfile, "settingsPath">, accountId: string): string | null {
  return profile.settingsPath ? profile.settingsPath.replace("{accountId}", normalizeAccountId(accountId)) : null;
}

/**
 * The base path of the plan endpoints for one account: the profile's plan base
 * path, else the settings path without its last segment (for
 * /api/internal/accounts/{accountId}/self-service-settings that is
 * /api/internal/accounts/{accountId}). Null when neither is set.
 */
export function planBasePathFor(profile: Pick<PlatformProfile, "settingsPath" | "planChanges">, accountId: string): string | null {
  const template = profile.planChanges.basePath
    ?? (profile.settingsPath && profile.settingsPath.lastIndexOf("/") > profile.settingsPath.indexOf("{accountId}")
      ? profile.settingsPath.slice(0, profile.settingsPath.lastIndexOf("/"))
      : null);
  if (!template || !template.includes("{accountId}")) return null;
  return template.replace(/\/+$/, "").replace("{accountId}", normalizeAccountId(accountId));
}

export function actionById(profile: Pick<PlatformProfile, "actions">, id: unknown): PlatformAction | null {
  return typeof id === "string" ? profile.actions.find((action) => action.id === id) ?? null : null;
}

const REQUEST_TIMEOUT_MS = 10_000;
const IN_PROGRESS_RETRIES = 3;
const IN_PROGRESS_DELAY_MS = 1_000;
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);
export const ACTOR_PHONE = /^[1-9]\d{7,14}$/;
/** The only plan endpoints a request may reach (relative to the account's plan base path). */
const PLAN_SUFFIX = /^\/(?:plan|plan-upgrade\/payment-link|plan-upgrade\/force|plan-upgrade\/orders\/[A-Za-z0-9_-]{1,64})$/;

/** https only (http only for a local development host); no credentials, query or fragment; no trailing slash. */
export function normalizePlatformBaseUrl(input: unknown): string {
  const text = typeof input === "string" ? input.trim() : "";
  if (!text || text.length > 300) throw unprocessable("Enter the platform API base URL, for example https://platform.example.com");
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw unprocessable("The platform API base URL is not a valid URL");
  }
  const local = LOCAL_HOSTS.has(url.hostname) || url.hostname.endsWith(".localhost");
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) throw unprocessable("The platform API base URL must use https");
  if (url.username || url.password) throw unprocessable("The platform API base URL must not contain a user name or password");
  if (url.search || url.hash) throw unprocessable("The platform API base URL must not contain a query or fragment");
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

/** The signature the platform expects for one request. */
export function platformSignature(input: { secret: string; method: string; path: string; timestamp: string; body: string }): string {
  const hmac = createHmac("sha256", input.secret);
  hmac.update(`v1\n${input.method.toUpperCase()}\n${input.path}\n${input.timestamp}\n`);
  hmac.update(Buffer.from(input.body, "utf8"));
  return `v1=${hmac.digest("hex")}`;
}

export type PlatformApiErrorCode =
  | "unauthorized"
  | "website_not_found"
  | "website_disabled"
  | "invalid_request"
  | "unknown_setting"
  | "not_owner"
  | "staff_not_allowed"
  | "too_many_attempts"
  | "missing_credentials"
  | "request_conflict"
  | "request_in_progress"
  | "upstream_unavailable"
  | "rate_limited"
  | "not_configured"
  | "unavailable"
  | "timeout"
  | "invalid_response"
  | "failed"
  // Plan changes (plan options, payment links, forced upgrades, link orders).
  | "plan_changes_disabled"
  | "package_not_allowed"
  | "period_not_allowed"
  | "no_active_plan_required"
  | "payment_unavailable"
  | "academy_disabled"
  | "order_not_found"
  | "quote_changed"
  | "request_failed";

/**
 * Fixed, customer-safe wording only: never the platform's raw message, a URL
 * with a token, or a stack. {noun} is the company's account noun.
 */
export const PLATFORM_ERROR_MESSAGES: Record<PlatformApiErrorCode, string> = {
  unauthorized: "The platform refused this connection. The team needs to check the connection settings.",
  website_not_found: "The platform does not know this {noun}.",
  website_disabled: "This {noun} is disabled on the platform, so its settings cannot be changed from here.",
  invalid_request: "The platform refused the request as invalid. The team will need to check it.",
  unknown_setting: "That setting cannot be changed from here.",
  not_owner: "The platform did not accept this person as the {noun}'s owner.",
  staff_not_allowed: "The platform does not accept changes approved by staff yet, so nothing was changed. The team needs to turn staff approval on in the platform.",
  too_many_attempts: "Too many attempts just now. Please try again later.",
  missing_credentials: "This setting cannot be turned on until its required details are saved in the {noun}'s settings.",
  request_conflict: "This confirmation was already used for a different change. Please make a new request.",
  request_in_progress: "The platform is still applying this change. Please check again in a moment.",
  upstream_unavailable: "The platform is temporarily unavailable. Please try again later; a new request will be needed.",
  rate_limited: "The platform is busy just now. Please try again in a minute.",
  not_configured: "The connection to the platform is not set up yet.",
  unavailable: "The platform did not answer.",
  timeout: "The platform did not answer in time.",
  invalid_response: "The platform answered in an unexpected format.",
  failed: "The platform request failed.",
  plan_changes_disabled: "Plan changes are not turned on from here yet, so nothing was changed. The team can handle it directly.",
  package_not_allowed: "That plan cannot be chosen for this {noun}. Check the plan options again.",
  period_not_allowed: "That billing period is not available for this plan. Check the plan options again.",
  no_active_plan_required: "This {noun} has no active plan, so this change cannot be made from here.",
  payment_unavailable: "Online payment is not available just now, so no payment link was created. Try again later.",
  academy_disabled: "This {noun} is disabled or being moved on the platform, so its plan cannot be changed from here right now.",
  order_not_found: "The platform does not know that payment link.",
  quote_changed: "The price or kind of this plan change has changed since it was quoted, so nothing was done.",
  request_failed: "The platform could not complete the earlier attempt, so nothing was done. A new attempt can be made.",
};

/**
 * Arabic wording of the plan-change errors; their messages read English, then
 * Arabic. Customer-safe like the English ones (no platform name, no raw text).
 */
export const PLAN_ERROR_MESSAGES_AR: Partial<Record<PlatformApiErrorCode, string>> = {
  plan_changes_disabled: "تغيير الباقة من هنا غير مفعّل بعد، لذلك لم يتغير شيء. يمكن للفريق التعامل معه مباشرة.",
  package_not_allowed: "لا يمكن اختيار هذه الباقة. راجع خيارات الباقات مرة أخرى.",
  period_not_allowed: "مدة الاشتراك هذه غير متاحة لهذه الباقة. راجع خيارات الباقات مرة أخرى.",
  no_active_plan_required: "لا توجد باقة فعّالة، لذلك لا يمكن إجراء هذا التغيير من هنا.",
  payment_unavailable: "الدفع الإلكتروني غير متاح حاليًا، لذلك لم يُنشأ رابط دفع. حاول لاحقًا.",
  academy_disabled: "لا يمكن تغيير الباقة من هنا حاليًا لأن {nounAr} في حالة إيقاف أو نقل على المنصة.",
  order_not_found: "رابط الدفع هذا غير معروف لدى المنصة.",
  quote_changed: "تغيّر سعر أو نوع تغيير الباقة منذ عرضه، لذلك لم يُنفَّذ شيء.",
  request_failed: "تعذّر على المنصة إكمال المحاولة السابقة، لذلك لم يُنفَّذ شيء. يمكن إجراء محاولة جديدة.",
};

const CONTRACT_ERROR_CODES = new Set<PlatformApiErrorCode>([
  "unauthorized", "website_not_found", "website_disabled", "invalid_request", "unknown_setting", "not_owner", "staff_not_allowed",
  "too_many_attempts", "missing_credentials", "request_conflict", "request_in_progress", "upstream_unavailable",
  "plan_changes_disabled", "package_not_allowed", "period_not_allowed", "no_active_plan_required", "payment_unavailable", "academy_disabled",
  "quote_changed", "request_failed",
]);

export function platformApiErrorMessage(code: string, noun: string = DEFAULT_PLATFORM_PROFILE.accountNoun.en, nounAr: string = DEFAULT_PLATFORM_PROFILE.accountNoun.ar): string {
  const template = PLATFORM_ERROR_MESSAGES[code as PlatformApiErrorCode] ?? PLATFORM_ERROR_MESSAGES.failed;
  const arabic = PLAN_ERROR_MESSAGES_AR[code as PlatformApiErrorCode];
  const english = template.replaceAll("{noun}", noun);
  return arabic ? `${english} · ${arabic.replaceAll("{nounAr}", nounAr)}` : english;
}

export class PlatformApiError extends Error {
  /** quote_changed only: the platform's fresh quote (mode and total), checked for shape. */
  quote?: { mode: string; total: number };
  constructor(readonly code: PlatformApiErrorCode, readonly status: number | null = null, noun?: string, nounAr?: string) {
    super(platformApiErrorMessage(code, noun, nounAr));
    this.name = "PlatformApiError";
  }
}

/** The fresh quote of a quote_changed answer: {quote: {mode, total}}; undefined when malformed. */
export function changedQuoteFrom(body: unknown): { mode: string; total: number } | undefined {
  const quote = (body as { quote?: { mode?: unknown; total?: unknown } } | null)?.quote;
  if (!quote || typeof quote !== "object") return undefined;
  const total = typeof quote.total === "string" && /^\d+(?:\.\d+)?$/.test(quote.total) ? Number(quote.total) : quote.total;
  if (typeof quote.mode !== "string" || !/^[a-z_]{1,20}$/.test(quote.mode) || typeof total !== "number" || !Number.isFinite(total) || total < 0) return undefined;
  return { mode: quote.mode, total: Math.round(total * 100) / 100 };
}

/** Map a response status and body to our code; the platform's own message text is ignored. */
export function platformErrorCodeFor(status: number, body: unknown): PlatformApiErrorCode {
  const code = (body as { error?: unknown } | null)?.error;
  if (typeof code === "string" && CONTRACT_ERROR_CODES.has(code as PlatformApiErrorCode)) return code as PlatformApiErrorCode;
  if (status === 401) return "unauthorized";
  if (status === 404) return "website_not_found";
  if (status === 429) return "rate_limited";
  if (status === 422) return "invalid_request";
  if (status === 503) return "upstream_unavailable";
  return status >= 500 ? "unavailable" : "failed";
}

export interface SelfServiceSettingState {
  value: boolean;
  available: boolean;
  note?: string;
}

export interface SelfServiceSettings {
  accountId: string;
  /** Only the company's allowed actions. */
  settings: Record<string, SelfServiceSettingState>;
  /** How many settings the platform returned in all. */
  total: number;
}

export interface SelfServiceSideEffect {
  key: string;
  from: unknown;
  to: unknown;
  note: string | null;
}

export interface SelfServiceChange {
  setting: string;
  previous: boolean | null;
  value: boolean;
  changed: boolean;
  sideEffects: SelfServiceSideEffect[];
  auditId: string | number | null;
}

export interface SelfServiceChangeRequest {
  setting: string;
  value: boolean;
  requestId: string;
  /**
   * Who approved: the account's owner (managerId) or linked staff (staffId,
   * staffName). phone: the sender's full number, digits only (^[1-9]\d{7,14}$).
   * The source comes from the profile.
   */
  actor: { managerId: number; phone: string } | { kind: "staff"; staffId: string; staffName: string; phone: string };
}

export const STAFF_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** A one-line display name for the platform's audit: no control characters, at most 100 characters. */
export function staffDisplayName(value: unknown): string {
  const name = (typeof value === "string" ? value : "").replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 100);
  return name || "Staff";
}

type FetchInit = { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal; redirect?: "error" | "follow" | "manual" };
type FetchLike = (url: string, init: FetchInit) => Promise<{ status: number; ok: boolean; text: () => Promise<string> }>;

function shortText(value: unknown, max = 300): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim().slice(0, max) : undefined;
}

export function parseSelfServiceSettings(body: unknown, accountId: string, allowedIds: readonly string[], noun?: string): SelfServiceSettings {
  const raw = body as { websiteId?: unknown; accountId?: unknown; settings?: unknown } | null;
  if (!raw || typeof raw !== "object" || !raw.settings || typeof raw.settings !== "object" || Array.isArray(raw.settings)) throw new PlatformApiError("invalid_response", null, noun);
  const echoed = raw.accountId ?? raw.websiteId;
  if (echoed !== undefined && String(echoed) !== accountId) throw new PlatformApiError("invalid_response", null, noun);
  const all = raw.settings as Record<string, unknown>;
  const settings: SelfServiceSettings["settings"] = {};
  for (const id of allowedIds) {
    const entry = all[id] as { value?: unknown; available?: unknown; note?: unknown } | undefined;
    if (!entry || typeof entry !== "object" || typeof entry.value !== "boolean") continue;
    const note = shortText(entry.note);
    settings[id] = { value: entry.value, available: entry.available !== false, ...(note ? { note } : {}) };
  }
  return { accountId, settings, total: Object.keys(all).length };
}

export function parseSelfServiceChange(body: unknown, expected: string, noun?: string): SelfServiceChange {
  const raw = body as Record<string, unknown> | null;
  if (!raw || typeof raw !== "object" || raw.setting !== expected || typeof raw.value !== "boolean") throw new PlatformApiError("invalid_response", null, noun);
  const sideEffects = Array.isArray(raw.sideEffects)
    ? raw.sideEffects.slice(0, 10).flatMap((effect) => {
        if (!effect || typeof effect !== "object") return [];
        const item = effect as Record<string, unknown>;
        const key = shortText(item.key, 80);
        if (!key) return [];
        const scalar = (value: unknown) => (typeof value === "boolean" || typeof value === "number" || value === null ? value : typeof value === "string" ? value.slice(0, 80) : null);
        return [{ key, from: scalar(item.from), to: scalar(item.to), note: shortText(item.note) ?? null }];
      })
    : [];
  const auditId = typeof raw.auditId === "string" || typeof raw.auditId === "number" ? raw.auditId : null;
  return {
    setting: expected,
    previous: typeof raw.previous === "boolean" ? raw.previous : null,
    value: raw.value,
    changed: raw.changed === true,
    sideEffects,
    auditId,
  };
}

export interface PlatformApiCredentials {
  baseUrl: string;
  token: string;
  signingSecret: string;
  profile: PlatformProfile;
}

/** One client per call; the secrets stay in this closure and in the request headers only. */
export function platformApiClient(
  connection: PlatformApiCredentials,
  deps: { fetch?: FetchLike; timeoutMs?: number; nowSeconds?: () => number; sleep?: (ms: number) => Promise<void> } = {},
) {
  const doFetch: FetchLike = deps.fetch ?? (globalThis.fetch as unknown as FetchLike);
  const timeoutMs = deps.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const nowSeconds = deps.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const { profile } = connection;
  const noun = profile.accountNoun.en;
  const allowedIds = profile.actions.map((action) => action.id);

  async function call(method: "GET" | "POST", accountIdInput: string, body?: unknown): Promise<unknown> {
    const path = settingsPathFor(profile, accountIdInput);
    if (!path) throw new PlatformApiError("not_configured", null, noun);
    return send(method, path, body);
  }

  /** One signed request to a path the profile produced (never one from a caller's text). */
  async function send(method: "GET" | "POST", path: string, body?: unknown): Promise<unknown> {
    const url = new URL(`${connection.baseUrl}${path}`);
    const rawBody = body === undefined ? "" : JSON.stringify(body);
    const timestamp = String(Math.trunc(nowSeconds()));
    const signature = platformSignature({ secret: connection.signingSecret, method, path: `${url.pathname}${url.search}`, timestamp, body: rawBody });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response: Awaited<ReturnType<FetchLike>>;
    try {
      response = await doFetch(url.toString(), {
        method,
        headers: {
          accept: "application/json",
          authorization: `Bearer ${connection.token}`,
          [profile.timestampHeader.toLowerCase()]: timestamp,
          [profile.signatureHeader.toLowerCase()]: signature,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: rawBody }),
        // Never follow a redirect: the token and signature must not reach another URL.
        redirect: "error",
        signal: controller.signal,
      });
    } catch (error) {
      throw new PlatformApiError(error instanceof Error && error.name === "AbortError" ? "timeout" : "unavailable", null, noun);
    } finally {
      clearTimeout(timer);
    }
    let parsed: unknown = null;
    try {
      const text = await response.text();
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    if (!response.ok) {
      const error = new PlatformApiError(platformErrorCodeFor(response.status, parsed), response.status, noun);
      if (error.code === "quote_changed") error.quote = changedQuoteFrom(parsed);
      throw error;
    }
    return parsed;
  }

  return {
    profile,
    /**
     * A signed request to one of the fixed plan endpoints of an account
     * (suffix "/plan", "/plan-upgrade/payment-link", "/plan-upgrade/force" or
     * "/plan-upgrade/orders/<digits or token>"). Not configured when plan
     * changes are off or no base path can be derived. Responses are parsed by
     * plan-api.ts.
     */
    async planRequest(method: "GET" | "POST", accountId: string, suffix: string, body?: unknown): Promise<unknown> {
      const nounAr = profile.accountNoun.ar;
      if (!profile.planChanges.enabled) throw new PlatformApiError("plan_changes_disabled", null, noun, nounAr);
      if (!PLAN_SUFFIX.test(suffix)) throw new PlatformApiError("invalid_request", null, noun, nounAr);
      const base = planBasePathFor(profile, accountId);
      if (!base) throw new PlatformApiError("not_configured", null, noun, nounAr);
      try {
        return await send(method, `${base}${suffix}`, body);
      } catch (error) {
        // Re-issue with the Arabic noun so plan errors read in both languages with the company's words.
        if (error instanceof PlatformApiError && PLAN_ERROR_MESSAGES_AR[error.code]) {
          const localized = new PlatformApiError(error.code, error.status, noun, nounAr);
          if (error.quote) localized.quote = error.quote;
          throw localized;
        }
        throw error;
      }
    },
    async settings(accountId: string): Promise<SelfServiceSettings> {
      return parseSelfServiceSettings(await call("GET", accountId), normalizeAccountId(accountId), allowedIds, noun);
    },
    /**
     * Apply one change. request_in_progress is retried with the SAME requestId
     * a few times; every other error is the caller's to handle. Only the
     * company's allowed actions may be sent.
     */
    async change(accountId: string, request: SelfServiceChangeRequest): Promise<SelfServiceChange> {
      if (!allowedIds.includes(request.setting)) throw new PlatformApiError("unknown_setting", null, noun);
      if (!ACTOR_PHONE.test(request.actor.phone)) throw new PlatformApiError("invalid_request", null, noun);
      const requested = request.actor;
      let actor: Record<string, unknown>;
      if ("kind" in requested) {
        if (requested.kind !== "staff" || !STAFF_ID.test(requested.staffId)) throw new PlatformApiError("invalid_request", null, noun);
        actor = { source: profile.actorSource, kind: "staff", staffId: requested.staffId, staffName: staffDisplayName(requested.staffName), phone: requested.phone };
      } else {
        actor = { source: profile.actorSource, managerId: requested.managerId, phone: requested.phone };
      }
      const body = {
        setting: request.setting,
        value: request.value,
        requestId: request.requestId,
        actor,
      };
      for (let attempt = 0; ; attempt += 1) {
        try {
          return parseSelfServiceChange(await call("POST", accountId, body), request.setting, noun);
        } catch (error) {
          if (!(error instanceof PlatformApiError) || error.code !== "request_in_progress" || attempt >= IN_PROGRESS_RETRIES - 1) throw error;
          await sleep(IN_PROGRESS_DELAY_MS * (attempt + 1));
        }
      }
    },
  };
}

export type PlatformApiClient = ReturnType<typeof platformApiClient>;

/** What any API may return about the connection. Never the token or the signing secret. */
export interface PlatformApiConnectionView {
  configured: boolean;
  baseUrl: string | null;
  token: { saved: boolean };
  signingSecret: { saved: boolean };
  testAccountId: string | null;
  defaultCountryCode: string;
  profile: PlatformProfile;
  lastTest: { at: string | null; status: string | null; message: string | null };
  updatedAt: string | null;
}

export interface SavePlatformApiConnectionInput extends PlatformProfileInput {
  baseUrl?: string;
  token?: string;
  removeToken?: boolean;
  signingSecret?: string;
  removeSigningSecret?: boolean;
  testAccountId?: string | null;
  defaultCountryCode?: string | null;
}

export interface PlatformApiTestResult {
  ok: boolean;
  code: string;
  message: string;
  settingsCount: number | null;
}

type ConnectionRow = typeof companyPlatformApiConnections.$inferSelect;

function originOf(baseUrl: string | null | undefined): string | null {
  if (!baseUrl) return null;
  try {
    return new URL(baseUrl).origin;
  } catch {
    return null;
  }
}

function secretInput(value: string | undefined, label: string): string {
  if (value === undefined) return "";
  const text = value.trim();
  if (text.length < 16 || text.length > 512 || /\s/.test(text)) throw unprocessable(`The ${label} must be 16 to 512 characters without spaces`);
  return text;
}

/** Only the stored keys, as written by normalizePlatformProfile. */
function storedProfile(profile: PlatformProfile): PlatformApiProfile {
  return {
    settingsPath: profile.settingsPath,
    timestampHeader: profile.timestampHeader,
    signatureHeader: profile.signatureHeader,
    actorSource: profile.actorSource,
    accountNoun: profile.accountNoun,
    actions: profile.actions,
    ownerLookupSql: profile.ownerLookupSql,
    infoTopics: profile.infoTopics,
    accountLookupSql: profile.accountLookupSql,
    staffApproval: profile.staffApproval,
    planChanges: profile.planChanges,
    mailLookup: profile.mailLookup,
  };
}

export function platformApiConnectionService(db: Db, deps: { secrets?: SecretFields; fetch?: FetchLike; now?: () => Date } = {}) {
  const secrets = deps.secrets ?? secretFields(db);
  const now = deps.now ?? (() => new Date());

  async function row(companyId: string): Promise<ConnectionRow | null> {
    const [found] = await db.select().from(companyPlatformApiConnections).where(eq(companyPlatformApiConnections.companyId, companyId));
    return found ?? null;
  }

  async function view(companyId: string, found?: ConnectionRow | null): Promise<PlatformApiConnectionView> {
    const current = found === undefined ? await row(companyId) : found;
    if (!current) {
      return {
        configured: false, baseUrl: null, token: { saved: false }, signingSecret: { saved: false }, testAccountId: null,
        defaultCountryCode: DEFAULT_ACADEMY_COUNTRY_CODE, profile: resolvePlatformProfile(null), lastTest: { at: null, status: null, message: null }, updatedAt: null,
      };
    }
    const active = await secrets.active(companyId, [current.tokenSecretId, current.signingSecretId]);
    const tokenSaved = Boolean(current.tokenSecretId && active.has(current.tokenSecretId));
    const signingSaved = Boolean(current.signingSecretId && active.has(current.signingSecretId));
    const profile = resolvePlatformProfile(current.profile);
    return {
      configured: tokenSaved && signingSaved && Boolean(profile.settingsPath),
      baseUrl: current.baseUrl,
      token: { saved: tokenSaved },
      signingSecret: { saved: signingSaved },
      testAccountId: current.testAcademyId,
      defaultCountryCode: current.defaultCountryCode ?? DEFAULT_ACADEMY_COUNTRY_CODE,
      profile,
      lastTest: { at: current.lastTestAt?.toISOString() ?? null, status: current.lastTestStatus, message: current.lastTestMessage },
      updatedAt: current.updatedAt.toISOString(),
    };
  }

  async function audit(companyId: string, action: string, actorUserId: string | null, details: Record<string, unknown>) {
    await logActivity(db, {
      companyId,
      actorType: actorUserId ? "user" : "system",
      actorId: actorUserId ?? "system",
      action,
      entityType: "platform_api_connection",
      entityId: companyId,
      details,
    });
  }

  /** Base URL, both secrets and the profile for a server-side call, or null when not fully set up. */
  async function resolve(companyId: string): Promise<PlatformApiCredentials | null> {
    const current = await row(companyId);
    if (!current?.tokenSecretId || !current.signingSecretId) return null;
    const profile = resolvePlatformProfile(current.profile);
    if (!profile.settingsPath) return null;
    try {
      const [token, signingSecret] = await Promise.all([
        secrets.resolve(companyId, current.tokenSecretId),
        secrets.resolve(companyId, current.signingSecretId),
      ]);
      return token && signingSecret ? { baseUrl: current.baseUrl, token, signingSecret, profile } : null;
    } catch {
      return null;
    }
  }

  return {
    view,
    resolve,

    /** The company's profile (generic defaults when nothing is saved). Never a secret. */
    async profile(companyId: string): Promise<PlatformProfile> {
      return resolvePlatformProfile((await row(companyId))?.profile);
    },

    /** A client for the company, or a PlatformApiError("not_configured"). */
    async client(companyId: string): Promise<PlatformApiClient> {
      const connection = await resolve(companyId);
      if (!connection) throw new PlatformApiError("not_configured", null, (await row(companyId).then((found) => resolvePlatformProfile(found?.profile))).accountNoun.en);
      return platformApiClient(connection, { fetch: deps.fetch });
    },

    /** The accounts' country for national-form phone numbers. */
    async accountCountryCode(companyId: string): Promise<string> {
      return (await row(companyId))?.defaultCountryCode ?? DEFAULT_ACADEMY_COUNTRY_CODE;
    },

    async save(companyId: string, input: SavePlatformApiConnectionInput, actorUserId: string | null): Promise<PlatformApiConnectionView> {
      const current = await row(companyId);
      const baseUrl = normalizePlatformBaseUrl(input.baseUrl ?? current?.baseUrl);
      const currentProfile = resolvePlatformProfile(current?.profile);
      const profile = normalizePlatformProfile(input, currentProfile);
      const noun = profile.accountNoun.en;
      const testAccountId = input.testAccountId === undefined
        ? current?.testAcademyId ?? null
        : input.testAccountId === null || input.testAccountId === ""
          ? null
          : (() => {
              try {
                return normalizeAccountId(input.testAccountId);
              } catch (error) {
                throw unprocessable(error instanceof CustomerDbQueryError ? `The test ${noun} id must be a positive number` : `The test ${noun} id is invalid`);
              }
            })();
      const defaultCountryCode = input.defaultCountryCode === undefined
        ? current?.defaultCountryCode ?? null
        : input.defaultCountryCode === null || input.defaultCountryCode === ""
          ? null
          : normalizeCountryCode(input.defaultCountryCode) ?? (() => { throw unprocessable("The default country code must be 1 to 4 digits, for example 966"); })();
      if (input.token !== undefined && input.removeToken) throw unprocessable("Give a new token or remove the saved one, not both");
      if (input.signingSecret !== undefined && input.removeSigningSecret) throw unprocessable("Give a new signing secret or remove the saved one, not both");
      const token = secretInput(input.token, "service token");
      const signingSecret = secretInput(input.signingSecret, "signing secret");

      // A new origin never inherits the old secrets: both must be given again, and the old ones are deleted.
      const originChanged = Boolean(current) && originOf(current!.baseUrl) !== originOf(baseUrl);
      if (originChanged && (!token || !signingSecret))
        throw unprocessable("The base URL points to a new server: enter a new service token and signing secret with it");

      let tokenSecretId = current?.tokenSecretId ?? null;
      let signingSecretId = current?.signingSecretId ?? null;
      const retired: Array<string | null> = [];
      if (originChanged) {
        retired.push(tokenSecretId, signingSecretId);
        tokenSecretId = null;
        signingSecretId = null;
      }
      if (token) tokenSecretId = await secrets.store(companyId, tokenSecretId, "platform_api_token", token, actorUserId);
      if (signingSecret) signingSecretId = await secrets.store(companyId, signingSecretId, "platform_api_signing_secret", signingSecret, actorUserId);
      if (input.removeToken && tokenSecretId) {
        retired.push(tokenSecretId);
        tokenSecretId = null;
      }
      if (input.removeSigningSecret && signingSecretId) {
        retired.push(signingSecretId);
        signingSecretId = null;
      }
      const values = {
        baseUrl, tokenSecretId, signingSecretId, testAcademyId: testAccountId, defaultCountryCode,
        profile: storedProfile(profile), updatedByUserId: actorUserId, updatedAt: now(),
      };
      const [saved] = await db
        .insert(companyPlatformApiConnections)
        .values({ companyId, ...values })
        .onConflictDoUpdate({ target: companyPlatformApiConnections.companyId, set: values })
        .returning();
      for (const id of retired) await secrets.remove(id);
      // Never a secret value, and never the saved SQL: only what changed.
      await audit(companyId, "platform_api_connection.updated", actorUserId, {
        baseUrlChanged: current?.baseUrl !== baseUrl,
        originChanged,
        tokenReplaced: Boolean(token),
        tokenRemoved: Boolean(input.removeToken) || (originChanged && !token),
        signingSecretReplaced: Boolean(signingSecret),
        signingSecretRemoved: Boolean(input.removeSigningSecret),
        testAccountId,
        defaultCountryCode,
        profileChanged: JSON.stringify(storedProfile(currentProfile)) !== JSON.stringify(storedProfile(profile)),
        actionIds: profile.actions.map((action) => action.id),
        infoTopicIds: profile.infoTopics.map((topic) => topic.id),
        ownerLookupConfigured: Boolean(profile.ownerLookupSql),
        staffApproval: profile.staffApproval,
        planChanges: profile.planChanges,
        mailLookupConfigured: Boolean(profile.mailLookup),
      });
      return view(companyId, saved ?? null);
    },

    async remove(companyId: string, actorUserId: string | null): Promise<{ removed: boolean }> {
      const current = await row(companyId);
      if (!current) return { removed: false };
      await db.delete(companyPlatformApiConnections).where(eq(companyPlatformApiConnections.companyId, companyId));
      await secrets.remove(current.tokenSecretId);
      await secrets.remove(current.signingSecretId);
      await audit(companyId, "platform_api_connection.removed", actorUserId, {});
      return { removed: true };
    },

    /** Read the test account's settings through the signed GET endpoint. */
    async test(companyId: string, actorUserId: string | null): Promise<PlatformApiTestResult> {
      const current = await row(companyId);
      const profile = resolvePlatformProfile(current?.profile);
      const noun = profile.accountNoun.en;
      let result: PlatformApiTestResult;
      if (!current) {
        result = { ok: false, code: "not_configured", message: platformApiErrorMessage("not_configured", noun), settingsCount: null };
      } else if (!current.testAcademyId) {
        result = { ok: false, code: "test_account_missing", message: `Enter a test ${noun} id (one the platform knows) first.`, settingsCount: null };
      } else {
        try {
          const connection = await resolve(companyId);
          if (!connection) throw new PlatformApiError("not_configured", null, noun);
          const answer = await platformApiClient(connection, { fetch: deps.fetch }).settings(current.testAcademyId);
          const count = answer.total;
          result = { ok: true, code: "ok", message: `Connected. Read ${count} setting${count === 1 ? "" : "s"} for ${noun} ${current.testAcademyId}.`, settingsCount: count };
        } catch (error) {
          const code = error instanceof PlatformApiError ? error.code : "failed";
          result = { ok: false, code, message: platformApiErrorMessage(code, noun), settingsCount: null };
        }
      }
      if (current) {
        await db
          .update(companyPlatformApiConnections)
          .set({ lastTestAt: now(), lastTestStatus: result.ok ? "ok" : "error", lastTestMessage: result.message })
          .where(eq(companyPlatformApiConnections.companyId, companyId));
      }
      await audit(companyId, "platform_api_connection.tested", actorUserId, { ok: result.ok, code: result.code });
      return result;
    },
  };
}

export type PlatformApiConnectionService = ReturnType<typeof platformApiConnectionService>;
