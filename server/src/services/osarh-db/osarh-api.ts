import { eq } from "drizzle-orm";
import { companyOsarhApiConnections, type Db } from "@paperclipai/db";
import { unprocessable } from "../../errors.js";
import { logActivity } from "../activity-log.js";
import { normalizeAcademyId, OsarhQueryError } from "./queries.js";
import { secretFields, type SecretFields } from "./secret-fields.js";

/**
 * The OSARH platform API (server to server) behind the customer academy_action
 * tool. Shared contract with OSARH (internal endpoint, service-token auth):
 *
 *   GET  {base}/api/internal/academies/{websiteId}/self-service-settings
 *        -> { websiteId, settings: { <id>: { value, available, note? } } }
 *   POST {base}/api/internal/academies/{websiteId}/self-service-settings
 *        { setting, value, requestId, actor: { source, managerId, phoneLast4 } }
 *        -> { setting, previous, value, changed, sideEffects: [{ key, from, to, note }], auditId }
 *   Errors: { error: <code>, message }
 *
 * The token is a company secret: never returned, logged or put in an error.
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
const REQUEST_TIMEOUT_MS = 10_000;
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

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

export type OsarhApiErrorCode =
  | "unknown_setting"
  | "not_owner"
  | "website_not_found"
  | "missing_credentials"
  | "unauthorized"
  | "not_configured"
  | "unavailable"
  | "timeout"
  | "invalid_response"
  | "failed";

/** Fixed wording only: never OSARH's raw message, a URL with a token, or a stack. */
const ERROR_MESSAGES: Record<OsarhApiErrorCode, string> = {
  unknown_setting: "That setting cannot be changed from here.",
  not_owner: "The platform did not accept this person as the academy's owner.",
  website_not_found: "The platform does not know this academy.",
  missing_credentials: "SMS cannot be turned on until the SMS account details (app id and sender) are saved in the academy's settings.",
  unauthorized: "The platform refused the service token. Check the OSARH API connection settings.",
  not_configured: "The connection to the platform is not set up yet.",
  unavailable: "The platform did not answer.",
  timeout: "The platform did not answer in time.",
  invalid_response: "The platform answered in an unexpected format.",
  failed: "The platform request failed.",
};
const CONTRACT_ERROR_CODES = new Set<OsarhApiErrorCode>(["unknown_setting", "not_owner", "website_not_found", "missing_credentials", "unauthorized"]);

export class OsarhApiError extends Error {
  constructor(readonly code: OsarhApiErrorCode, readonly status: number | null = null) {
    super(ERROR_MESSAGES[code]);
    this.name = "OsarhApiError";
  }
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
  actor: { source: typeof OSARH_API_ACTOR_SOURCE; managerId: number; phoneLast4: string };
}

type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<{ status: number; ok: boolean; text: () => Promise<string> }>;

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

/** One client per call; the token stays in this closure and in the Authorization header only. */
export function osarhApiClient(connection: { baseUrl: string; token: string }, deps: { fetch?: FetchLike; timeoutMs?: number } = {}) {
  const doFetch: FetchLike = deps.fetch ?? (globalThis.fetch as unknown as FetchLike);
  const timeoutMs = deps.timeoutMs ?? REQUEST_TIMEOUT_MS;

  async function call(method: "GET" | "POST", academyId: string, body?: unknown): Promise<unknown> {
    const websiteId = normalizeAcademyId(academyId);
    const url = `${connection.baseUrl}/api/internal/academies/${websiteId}/self-service-settings`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response: Awaited<ReturnType<FetchLike>>;
    try {
      response = await doFetch(url, {
        method,
        headers: {
          accept: "application/json",
          authorization: `Bearer ${connection.token}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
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
    if (!response.ok) {
      const code = (parsed as { error?: unknown } | null)?.error;
      if (typeof code === "string" && CONTRACT_ERROR_CODES.has(code as OsarhApiErrorCode)) throw new OsarhApiError(code as OsarhApiErrorCode, response.status);
      if (response.status === 401) throw new OsarhApiError("unauthorized", 401);
      if (response.status === 404) throw new OsarhApiError("website_not_found", 404);
      throw new OsarhApiError(response.status >= 500 ? "unavailable" : "failed", response.status);
    }
    return parsed;
  }

  return {
    async settings(academyId: string): Promise<SelfServiceSettings> {
      return parseSelfServiceSettings(await call("GET", academyId), normalizeAcademyId(academyId));
    },
    async change(academyId: string, request: SelfServiceChangeRequest): Promise<SelfServiceChange> {
      return parseSelfServiceChange(await call("POST", academyId, request), request.setting);
    },
  };
}

export type OsarhApiClient = ReturnType<typeof osarhApiClient>;

/** What any API may return about the connection. Never the token. */
export interface OsarhApiConnectionView {
  configured: boolean;
  baseUrl: string | null;
  token: { saved: boolean };
  testAcademyId: string | null;
  lastTest: { at: string | null; status: string | null; message: string | null };
  updatedAt: string | null;
}

export interface SaveOsarhApiConnectionInput {
  baseUrl?: string;
  token?: string;
  removeToken?: boolean;
  testAcademyId?: string | null;
}

export interface OsarhApiTestResult {
  ok: boolean;
  code: string;
  message: string;
  settingsCount: number | null;
}

type ConnectionRow = typeof companyOsarhApiConnections.$inferSelect;

export function osarhApiConnectionService(db: Db, deps: { secrets?: SecretFields; fetch?: FetchLike; now?: () => Date } = {}) {
  const secrets = deps.secrets ?? secretFields(db);
  const now = deps.now ?? (() => new Date());

  async function row(companyId: string): Promise<ConnectionRow | null> {
    const [found] = await db.select().from(companyOsarhApiConnections).where(eq(companyOsarhApiConnections.companyId, companyId));
    return found ?? null;
  }

  async function view(companyId: string, found?: ConnectionRow | null): Promise<OsarhApiConnectionView> {
    const current = found === undefined ? await row(companyId) : found;
    if (!current) return { configured: false, baseUrl: null, token: { saved: false }, testAcademyId: null, lastTest: { at: null, status: null, message: null }, updatedAt: null };
    const saved = current.tokenSecretId ? (await secrets.active(companyId, [current.tokenSecretId])).has(current.tokenSecretId) : false;
    return {
      configured: saved,
      baseUrl: current.baseUrl,
      token: { saved },
      testAcademyId: current.testAcademyId,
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

  /** Base URL and token for a server-side call, or null when not set up. */
  async function resolve(companyId: string): Promise<{ baseUrl: string; token: string } | null> {
    const current = await row(companyId);
    if (!current?.tokenSecretId) return null;
    try {
      const token = await secrets.resolve(companyId, current.tokenSecretId);
      return token ? { baseUrl: current.baseUrl, token } : null;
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
      if (input.token !== undefined && input.removeToken) throw unprocessable("Give a new token or remove the saved one, not both");
      const token = typeof input.token === "string" ? input.token.trim() : "";
      if (input.token !== undefined && (token.length < 16 || token.length > 512 || /\s/.test(token)))
        throw unprocessable("The service token must be 16 to 512 characters without spaces");
      let tokenSecretId = current?.tokenSecretId ?? null;
      if (token) tokenSecretId = await secrets.store(companyId, tokenSecretId, "osarh_api_token", token, actorUserId);
      if (input.removeToken && tokenSecretId) {
        await secrets.remove(tokenSecretId);
        tokenSecretId = null;
      }
      const values = { baseUrl, tokenSecretId, testAcademyId, updatedByUserId: actorUserId, updatedAt: now() };
      const [saved] = await db
        .insert(companyOsarhApiConnections)
        .values({ companyId, ...values })
        .onConflictDoUpdate({ target: companyOsarhApiConnections.companyId, set: values })
        .returning();
      // Never the token: only whether one was set or removed.
      await audit(companyId, "osarh_api_connection.updated", actorUserId, {
        baseUrlChanged: current?.baseUrl !== baseUrl,
        tokenReplaced: Boolean(token),
        tokenRemoved: Boolean(input.removeToken),
        testAcademyId,
      });
      return view(companyId, saved ?? null);
    },

    async remove(companyId: string, actorUserId: string | null): Promise<{ removed: boolean }> {
      const current = await row(companyId);
      if (!current) return { removed: false };
      await db.delete(companyOsarhApiConnections).where(eq(companyOsarhApiConnections.companyId, companyId));
      await secrets.remove(current.tokenSecretId);
      await audit(companyId, "osarh_api_connection.removed", actorUserId, {});
      return { removed: true };
    },

    /** Read the test academy's settings through the GET endpoint. */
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
          result = { ok: false, code, message: ERROR_MESSAGES[code as OsarhApiErrorCode] ?? ERROR_MESSAGES.failed, settingsCount: null };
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
