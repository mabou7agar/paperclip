import { createHmac } from "node:crypto";
import { eq } from "drizzle-orm";
import { companyOsarhApiConnections, type Db } from "@paperclipai/db";
import { unprocessable } from "../../errors.js";
import { logActivity } from "../activity-log.js";
import { normalizeAcademyId, OsarhQueryError } from "./queries.js";
import { secretFields, type SecretFields } from "./secret-fields.js";
import { DEFAULT_ACADEMY_COUNTRY_CODE, normalizeCountryCode } from "./phone-numbers.js";

/**
 * The OSARH platform API (server to server) behind the customer academy_action
 * tool. Contract (OSARH PR #4045):
 *
 *   GET  {base}/api/internal/academies/{websiteId}/self-service-settings
 *        -> { websiteId, settings: { <id>: { value, available, note? } } }
 *   POST {base}/api/internal/academies/{websiteId}/self-service-settings
 *        { setting, value, requestId, actor: { source, managerId, phone } }
 *        -> { setting, previous, value, changed, sideEffects: [{ key, from, to, note }], auditId }
 *   Errors: { error: <code>, message }; OSARH's message is never relayed.
 *
 * Every request carries:
 *   Authorization: Bearer <token>
 *   X-Osarh-Timestamp: unix seconds
 *   X-Osarh-Signature: v1=<hex HMAC-SHA256(signingSecret, "v1\n"+METHOD+"\n"+path(with query)+"\n"+timestamp+"\n"+rawBody)>
 * where rawBody is the exact bytes sent (empty for GET). Requests never follow
 * a redirect, so the token cannot leave for another origin.
 *
 * The token and the signing secret are company secrets: never returned,
 * logged or put in an error.
 */

/** The allow-list of settings an academy owner may change from chat (same ids as OSARH). */
export const SELF_SERVICE_SETTING_IDS = [
  "sms",
  "renewal_reminder_email",
  "screenshot_detection",
  "lesson_bottom_bar",
  "search_hide_sub_categories",
  "search_hide_most_ordered",
] as const;
export type SelfServiceSettingId = (typeof SELF_SERVICE_SETTING_IDS)[number];

export const SELF_SERVICE_SETTING_LABELS: Record<SelfServiceSettingId, { en: string; ar: string }> = {
  sms: { en: "SMS sending (Unifonic)", ar: "إرسال الرسائل النصية (Unifonic)" },
  renewal_reminder_email: { en: "subscription renewal reminder emails", ar: "رسائل البريد للتذكير بتجديد الاشتراك" },
  screenshot_detection: { en: "screenshot detection", ar: "كشف لقطات الشاشة" },
  lesson_bottom_bar: { en: "the lesson bottom bar", ar: "الشريط السفلي في الدرس" },
  search_hide_sub_categories: { en: "hiding the sub-categories section in search", ar: "إخفاء قسم التصنيفات الفرعية في البحث" },
  search_hide_most_ordered: { en: "hiding the most-ordered section in search", ar: "إخفاء قسم الأكثر طلبًا في البحث" },
};

export function isSelfServiceSettingId(value: unknown): value is SelfServiceSettingId {
  return typeof value === "string" && (SELF_SERVICE_SETTING_IDS as readonly string[]).includes(value);
}

export const OSARH_API_ACTOR_SOURCE = "paperclip-whatsapp" as const;
export const OSARH_TIMESTAMP_HEADER = "x-osarh-timestamp";
export const OSARH_SIGNATURE_HEADER = "x-osarh-signature";
const REQUEST_TIMEOUT_MS = 10_000;
const IN_PROGRESS_RETRIES = 3;
const IN_PROGRESS_DELAY_MS = 1_000;
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);
const ACTOR_PHONE = /^[1-9]\d{7,14}$/;

/** https only (http only for a local development host); no credentials, query or fragment; no trailing slash. */
export function normalizeOsarhBaseUrl(input: unknown): string {
  const text = typeof input === "string" ? input.trim() : "";
  if (!text || text.length > 300) throw unprocessable("Enter the OSARH API base URL, for example https://osarh.example.com");
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw unprocessable("The OSARH API base URL is not a valid URL");
  }
  const local = LOCAL_HOSTS.has(url.hostname) || url.hostname.endsWith(".localhost");
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) throw unprocessable("The OSARH API base URL must use https");
  if (url.username || url.password) throw unprocessable("The OSARH API base URL must not contain a user name or password");
  if (url.search || url.hash) throw unprocessable("The OSARH API base URL must not contain a query or fragment");
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

/** The signature OSARH expects for one request. */
export function osarhSignature(input: { secret: string; method: string; path: string; timestamp: string; body: string }): string {
  const hmac = createHmac("sha256", input.secret);
  hmac.update(`v1\n${input.method.toUpperCase()}\n${input.path}\n${input.timestamp}\n`);
  hmac.update(Buffer.from(input.body, "utf8"));
  return `v1=${hmac.digest("hex")}`;
}

export type OsarhApiErrorCode =
  | "unauthorized"
  | "website_not_found"
  | "website_disabled"
  | "invalid_request"
  | "unknown_setting"
  | "not_owner"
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
  | "failed";

/** Fixed, customer-safe wording only: never OSARH's raw message, a URL with a token, or a stack. */
const ERROR_MESSAGES: Record<OsarhApiErrorCode, string> = {
  unauthorized: "The platform refused this connection. The team needs to check the connection settings.",
  website_not_found: "The platform does not know this academy.",
  website_disabled: "This academy is disabled on the platform, so its settings cannot be changed from here.",
  invalid_request: "The platform refused the request as invalid. The team will need to check it.",
  unknown_setting: "That setting cannot be changed from here.",
  not_owner: "The platform did not accept this person as the academy's owner.",
  too_many_attempts: "Too many attempts just now. Please try again later.",
  missing_credentials: "SMS cannot be turned on until the SMS account details (app id and sender) are saved in the academy's settings.",
  request_conflict: "This confirmation was already used for a different change. Please make a new request.",
  request_in_progress: "The platform is still applying this change. Please check again in a moment.",
  upstream_unavailable: "The platform is temporarily unavailable. Please try again later; a new request will be needed.",
  rate_limited: "The platform is busy just now. Please try again in a minute.",
  not_configured: "The connection to the platform is not set up yet.",
  unavailable: "The platform did not answer.",
  timeout: "The platform did not answer in time.",
  invalid_response: "The platform answered in an unexpected format.",
  failed: "The platform request failed.",
};
const CONTRACT_ERROR_CODES = new Set<OsarhApiErrorCode>([
  "unauthorized", "website_not_found", "website_disabled", "invalid_request", "unknown_setting", "not_owner",
  "too_many_attempts", "missing_credentials", "request_conflict", "request_in_progress", "upstream_unavailable",
]);

export function osarhApiErrorMessage(code: string): string {
  return ERROR_MESSAGES[code as OsarhApiErrorCode] ?? ERROR_MESSAGES.failed;
}

export class OsarhApiError extends Error {
  constructor(readonly code: OsarhApiErrorCode, readonly status: number | null = null) {
    super(ERROR_MESSAGES[code]);
    this.name = "OsarhApiError";
  }
}

/** Map a response status and body to our code; OSARH's own message text is ignored. */
export function osarhErrorCodeFor(status: number, body: unknown): OsarhApiErrorCode {
  const code = (body as { error?: unknown } | null)?.error;
  if (typeof code === "string" && CONTRACT_ERROR_CODES.has(code as OsarhApiErrorCode)) return code as OsarhApiErrorCode;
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
  websiteId: string;
  settings: Partial<Record<SelfServiceSettingId, SelfServiceSettingState>>;
}

export interface SelfServiceSideEffect {
  key: string;
  from: unknown;
  to: unknown;
  note: string | null;
}

export interface SelfServiceChange {
  setting: SelfServiceSettingId;
  previous: boolean | null;
  value: boolean;
  changed: boolean;
  sideEffects: SelfServiceSideEffect[];
  auditId: string | number | null;
}

export interface SelfServiceChangeRequest {
  setting: SelfServiceSettingId;
  value: boolean;
  requestId: string;
  /** phone: the sender's full number, digits only (^[1-9]\d{7,14}$). */
  actor: { source: typeof OSARH_API_ACTOR_SOURCE; managerId: number; phone: string };
}

type FetchInit = { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal; redirect?: "error" | "follow" | "manual" };
type FetchLike = (url: string, init: FetchInit) => Promise<{ status: number; ok: boolean; text: () => Promise<string> }>;

function shortText(value: unknown, max = 300): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim().slice(0, max) : undefined;
}

export function parseSelfServiceSettings(body: unknown, websiteId: string): SelfServiceSettings {
  const raw = body as { websiteId?: unknown; settings?: unknown } | null;
  if (!raw || typeof raw !== "object" || !raw.settings || typeof raw.settings !== "object" || Array.isArray(raw.settings)) throw new OsarhApiError("invalid_response");
  if (raw.websiteId !== undefined && String(raw.websiteId) !== websiteId) throw new OsarhApiError("invalid_response");
  const settings: SelfServiceSettings["settings"] = {};
  for (const id of SELF_SERVICE_SETTING_IDS) {
    const entry = (raw.settings as Record<string, unknown>)[id] as { value?: unknown; available?: unknown; note?: unknown } | undefined;
    if (!entry || typeof entry !== "object" || typeof entry.value !== "boolean") continue;
    const note = shortText(entry.note);
    settings[id] = { value: entry.value, available: entry.available !== false, ...(note ? { note } : {}) };
  }
  return { websiteId, settings };
}

export function parseSelfServiceChange(body: unknown, expected: SelfServiceSettingId): SelfServiceChange {
  const raw = body as Record<string, unknown> | null;
  if (!raw || typeof raw !== "object" || raw.setting !== expected || typeof raw.value !== "boolean") throw new OsarhApiError("invalid_response");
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

export interface OsarhApiCredentials {
  baseUrl: string;
  token: string;
  signingSecret: string;
}

/** One client per call; the secrets stay in this closure and in the request headers only. */
export function osarhApiClient(
  connection: OsarhApiCredentials,
  deps: { fetch?: FetchLike; timeoutMs?: number; nowSeconds?: () => number; sleep?: (ms: number) => Promise<void> } = {},
) {
  const doFetch: FetchLike = deps.fetch ?? (globalThis.fetch as unknown as FetchLike);
  const timeoutMs = deps.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const nowSeconds = deps.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  async function call(method: "GET" | "POST", academyId: string, body?: unknown): Promise<unknown> {
    const websiteId = normalizeAcademyId(academyId);
    const url = new URL(`${connection.baseUrl}/api/internal/academies/${websiteId}/self-service-settings`);
    const rawBody = body === undefined ? "" : JSON.stringify(body);
    const timestamp = String(Math.trunc(nowSeconds()));
    const signature = osarhSignature({ secret: connection.signingSecret, method, path: `${url.pathname}${url.search}`, timestamp, body: rawBody });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response: Awaited<ReturnType<FetchLike>>;
    try {
      response = await doFetch(url.toString(), {
        method,
        headers: {
          accept: "application/json",
          authorization: `Bearer ${connection.token}`,
          [OSARH_TIMESTAMP_HEADER]: timestamp,
          [OSARH_SIGNATURE_HEADER]: signature,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: rawBody }),
        // Never follow a redirect: the token and signature must not reach another URL.
        redirect: "error",
        signal: controller.signal,
      });
    } catch (error) {
      throw new OsarhApiError(error instanceof Error && error.name === "AbortError" ? "timeout" : "unavailable");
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
    if (!response.ok) throw new OsarhApiError(osarhErrorCodeFor(response.status, parsed), response.status);
    return parsed;
  }

  return {
    async settings(academyId: string): Promise<SelfServiceSettings> {
      return parseSelfServiceSettings(await call("GET", academyId), normalizeAcademyId(academyId));
    },
    /**
     * Apply one change. request_in_progress is retried with the SAME requestId
     * a few times; every other error is the caller's to handle.
     */
    async change(academyId: string, request: SelfServiceChangeRequest): Promise<SelfServiceChange> {
      if (!ACTOR_PHONE.test(request.actor.phone)) throw new OsarhApiError("invalid_request");
      for (let attempt = 0; ; attempt += 1) {
        try {
          return parseSelfServiceChange(await call("POST", academyId, request), request.setting);
        } catch (error) {
          if (!(error instanceof OsarhApiError) || error.code !== "request_in_progress" || attempt >= IN_PROGRESS_RETRIES - 1) throw error;
          await sleep(IN_PROGRESS_DELAY_MS * (attempt + 1));
        }
      }
    },
  };
}

export type OsarhApiClient = ReturnType<typeof osarhApiClient>;

/** What any API may return about the connection. Never the token or the signing secret. */
export interface OsarhApiConnectionView {
  configured: boolean;
  baseUrl: string | null;
  token: { saved: boolean };
  signingSecret: { saved: boolean };
  testAcademyId: string | null;
  defaultCountryCode: string;
  lastTest: { at: string | null; status: string | null; message: string | null };
  updatedAt: string | null;
}

export interface SaveOsarhApiConnectionInput {
  baseUrl?: string;
  token?: string;
  removeToken?: boolean;
  signingSecret?: string;
  removeSigningSecret?: boolean;
  testAcademyId?: string | null;
  defaultCountryCode?: string | null;
}

export interface OsarhApiTestResult {
  ok: boolean;
  code: string;
  message: string;
  settingsCount: number | null;
}

type ConnectionRow = typeof companyOsarhApiConnections.$inferSelect;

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

export function osarhApiConnectionService(db: Db, deps: { secrets?: SecretFields; fetch?: FetchLike; now?: () => Date } = {}) {
  const secrets = deps.secrets ?? secretFields(db);
  const now = deps.now ?? (() => new Date());

  async function row(companyId: string): Promise<ConnectionRow | null> {
    const [found] = await db.select().from(companyOsarhApiConnections).where(eq(companyOsarhApiConnections.companyId, companyId));
    return found ?? null;
  }

  async function view(companyId: string, found?: ConnectionRow | null): Promise<OsarhApiConnectionView> {
    const current = found === undefined ? await row(companyId) : found;
    if (!current) {
      return {
        configured: false, baseUrl: null, token: { saved: false }, signingSecret: { saved: false }, testAcademyId: null,
        defaultCountryCode: DEFAULT_ACADEMY_COUNTRY_CODE, lastTest: { at: null, status: null, message: null }, updatedAt: null,
      };
    }
    const active = await secrets.active(companyId, [current.tokenSecretId, current.signingSecretId]);
    const tokenSaved = Boolean(current.tokenSecretId && active.has(current.tokenSecretId));
    const signingSaved = Boolean(current.signingSecretId && active.has(current.signingSecretId));
    return {
      configured: tokenSaved && signingSaved,
      baseUrl: current.baseUrl,
      token: { saved: tokenSaved },
      signingSecret: { saved: signingSaved },
      testAcademyId: current.testAcademyId,
      defaultCountryCode: current.defaultCountryCode ?? DEFAULT_ACADEMY_COUNTRY_CODE,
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
      entityType: "osarh_api_connection",
      entityId: companyId,
      details,
    });
  }

  /** Base URL and both secrets for a server-side call, or null when not fully set up. */
  async function resolve(companyId: string): Promise<OsarhApiCredentials | null> {
    const current = await row(companyId);
    if (!current?.tokenSecretId || !current.signingSecretId) return null;
    try {
      const [token, signingSecret] = await Promise.all([
        secrets.resolve(companyId, current.tokenSecretId),
        secrets.resolve(companyId, current.signingSecretId),
      ]);
      return token && signingSecret ? { baseUrl: current.baseUrl, token, signingSecret } : null;
    } catch {
      return null;
    }
  }

  return {
    view,
    resolve,

    /** A client for the company, or an OsarhApiError("not_configured"). */
    async client(companyId: string): Promise<OsarhApiClient> {
      const connection = await resolve(companyId);
      if (!connection) throw new OsarhApiError("not_configured");
      return osarhApiClient(connection, { fetch: deps.fetch });
    },

    /** The academies' country for national-form phone numbers. */
    async academyCountryCode(companyId: string): Promise<string> {
      return (await row(companyId))?.defaultCountryCode ?? DEFAULT_ACADEMY_COUNTRY_CODE;
    },

    async save(companyId: string, input: SaveOsarhApiConnectionInput, actorUserId: string | null): Promise<OsarhApiConnectionView> {
      const current = await row(companyId);
      const baseUrl = normalizeOsarhBaseUrl(input.baseUrl ?? current?.baseUrl);
      const testAcademyId = input.testAcademyId === undefined
        ? current?.testAcademyId ?? null
        : input.testAcademyId === null || input.testAcademyId === ""
          ? null
          : (() => {
              try {
                return normalizeAcademyId(input.testAcademyId);
              } catch (error) {
                throw unprocessable(error instanceof OsarhQueryError ? "The test academy id must be a positive number" : "The test academy id is invalid");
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
      if (token) tokenSecretId = await secrets.store(companyId, tokenSecretId, "osarh_api_token", token, actorUserId);
      if (signingSecret) signingSecretId = await secrets.store(companyId, signingSecretId, "osarh_api_signing_secret", signingSecret, actorUserId);
      if (input.removeToken && tokenSecretId) {
        retired.push(tokenSecretId);
        tokenSecretId = null;
      }
      if (input.removeSigningSecret && signingSecretId) {
        retired.push(signingSecretId);
        signingSecretId = null;
      }
      const values = { baseUrl, tokenSecretId, signingSecretId, testAcademyId, defaultCountryCode, updatedByUserId: actorUserId, updatedAt: now() };
      const [saved] = await db
        .insert(companyOsarhApiConnections)
        .values({ companyId, ...values })
        .onConflictDoUpdate({ target: companyOsarhApiConnections.companyId, set: values })
        .returning();
      for (const id of retired) await secrets.remove(id);
      // Never a secret value: only whether one was set or removed.
      await audit(companyId, "osarh_api_connection.updated", actorUserId, {
        baseUrlChanged: current?.baseUrl !== baseUrl,
        originChanged,
        tokenReplaced: Boolean(token),
        tokenRemoved: Boolean(input.removeToken) || (originChanged && !token),
        signingSecretReplaced: Boolean(signingSecret),
        signingSecretRemoved: Boolean(input.removeSigningSecret),
        testAcademyId,
        defaultCountryCode,
      });
      return view(companyId, saved ?? null);
    },

    async remove(companyId: string, actorUserId: string | null): Promise<{ removed: boolean }> {
      const current = await row(companyId);
      if (!current) return { removed: false };
      await db.delete(companyOsarhApiConnections).where(eq(companyOsarhApiConnections.companyId, companyId));
      await secrets.remove(current.tokenSecretId);
      await secrets.remove(current.signingSecretId);
      await audit(companyId, "osarh_api_connection.removed", actorUserId, {});
      return { removed: true };
    },

    /** Read the test academy's settings through the signed GET endpoint. */
    async test(companyId: string, actorUserId: string | null): Promise<OsarhApiTestResult> {
      const current = await row(companyId);
      let result: OsarhApiTestResult;
      if (!current) {
        result = { ok: false, code: "not_configured", message: ERROR_MESSAGES.not_configured, settingsCount: null };
      } else if (!current.testAcademyId) {
        result = { ok: false, code: "test_academy_missing", message: "Enter a test academy id (an academy the platform knows) first.", settingsCount: null };
      } else {
        try {
          const connection = await resolve(companyId);
          if (!connection) throw new OsarhApiError("not_configured");
          const answer = await osarhApiClient(connection, { fetch: deps.fetch }).settings(current.testAcademyId);
          const count = Object.keys(answer.settings).length;
          result = { ok: true, code: "ok", message: `Connected. Read ${count} setting${count === 1 ? "" : "s"} for academy ${current.testAcademyId}.`, settingsCount: count };
        } catch (error) {
          const code = error instanceof OsarhApiError ? error.code : "failed";
          result = { ok: false, code, message: osarhApiErrorMessage(code), settingsCount: null };
        }
      }
      if (current) {
        await db
          .update(companyOsarhApiConnections)
          .set({ lastTestAt: now(), lastTestStatus: result.ok ? "ok" : "error", lastTestMessage: result.message })
          .where(eq(companyOsarhApiConnections.companyId, companyId));
      }
      await audit(companyId, "osarh_api_connection.tested", actorUserId, { ok: result.ok, code: result.code });
      return result;
    },
  };
}

export type OsarhApiConnectionService = ReturnType<typeof osarhApiConnectionService>;
