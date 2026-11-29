import { osarhDbSidecarConfig, type OsarhDbSidecarConfig } from "./sidecar-config.js";
import { osarhDbSignedHeaders } from "./signature.js";

/** The connection as pushed to the sidecar's memory. Secrets travel only on the internal network. */
export interface OsarhDbSidecarPush {
  connectionId: string;
  revision: string;
  ssh: { host: string; port: number; username: string; privateKey: string; hostKeyFingerprint: string | null };
  mysql: { host: string; port: number; user: string; password: string };
  centralDatabase: string;
  tenantDatabasePattern: string;
  limits: { statementTimeoutMs: number; maxRows: number };
}

export type OsarhDbCell = string | number | boolean | null;

export interface OsarhDbQueryResult {
  columns: string[];
  rows: OsarhDbCell[][];
  rowCount: number;
  truncated: boolean;
  durationMs: number;
}

export interface OsarhDbTestResult {
  ok: true;
  hostKeyFingerprint: string | null;
  pinned: boolean;
  serverVersion: string;
}

export interface OsarhDbSchema {
  database: string;
  tables: Array<{ name: string; columns: Array<{ name: string; type: string; nullable: boolean; key: string | null }> }>;
  truncated: boolean;
}

export class OsarhDbSidecarError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "OsarhDbSidecarError";
  }
}

const SAFE_CODE = /^[a-z_]{1,64}$/;
const FINGERPRINT = /^SHA256:[A-Za-z0-9+/]{43}$/;

function cell(value: unknown): OsarhDbCell {
  if (value === null || value === undefined) return null;
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return value;
  return String(value);
}

export class OsarhDbSidecarClient {
  constructor(
    private readonly configSource: () => OsarhDbSidecarConfig = () => osarhDbSidecarConfig(),
    private readonly fetchImpl: typeof fetch = globalThis.fetch,
  ) {}

  private async request(method: "GET" | "POST" | "DELETE", path: string, body?: unknown, timeoutMs = 20_000): Promise<Record<string, unknown>> {
    const config = this.configSource();
    const text = body === undefined ? "" : JSON.stringify(body);
    let response: Response;
    try {
      response = await this.fetchImpl(`${config.url}${path}`, {
        method,
        headers: {
          ...osarhDbSignedHeaders({ secret: config.secret, method, path, body: text }),
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        body: body === undefined ? undefined : text,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      // Never surface fetch internals: they may echo the sidecar URL.
      throw new OsarhDbSidecarError("unavailable", "The database service did not answer");
    }
    const value = (await response.json().catch(() => null)) as Record<string, unknown> | null;
    if (response.status === 401)
      throw new OsarhDbSidecarError("unauthorized", "The database service refused Paperclip's signature; check PAPERCLIP_OSARH_DB_SIDECAR_SECRET", 401);
    if (!response.ok) {
      const code = typeof value?.error === "string" && SAFE_CODE.test(value.error) ? value.error : "failed";
      const message = typeof value?.message === "string" && value.message.length <= 300 ? value.message : "The database request failed";
      throw new OsarhDbSidecarError(code, message, response.status);
    }
    if (!value || typeof value !== "object") throw new OsarhDbSidecarError("invalid_response", "The database service returned an invalid response");
    return value;
  }

  async health(): Promise<{ configured: boolean; revision: string | null; pinned: boolean }> {
    const body = await this.request("GET", "/health");
    return { configured: body.configured === true, revision: typeof body.revision === "string" ? body.revision : null, pinned: body.pinned === true };
  }

  async pushConfig(config: OsarhDbSidecarPush): Promise<{ revision: string; pinned: boolean }> {
    const body = await this.request("POST", "/config", config);
    return { revision: String(body.revision ?? ""), pinned: body.pinned === true };
  }

  async clearConfig(): Promise<void> {
    await this.request("DELETE", "/config");
  }

  async test(): Promise<OsarhDbTestResult> {
    const body = await this.request("POST", "/test", undefined, 30_000);
    return {
      ok: true,
      hostKeyFingerprint: typeof body.hostKeyFingerprint === "string" && FINGERPRINT.test(body.hostKeyFingerprint) ? body.hostKeyFingerprint : null,
      pinned: body.pinned === true,
      serverVersion: typeof body.serverVersion === "string" ? body.serverVersion.slice(0, 64) : "",
    };
  }

  async query(input: { database: string; sql: string; params?: Array<string | number | boolean | null>; timeoutMs: number; maxRows: number }): Promise<OsarhDbQueryResult> {
    const body = await this.request("POST", "/query", input, input.timeoutMs + 15_000);
    const columns = Array.isArray(body.columns) ? body.columns.map((c) => String(c)) : [];
    const rows = Array.isArray(body.rows)
      ? body.rows.slice(0, input.maxRows).map((row) => (Array.isArray(row) ? row.map(cell) : []))
      : [];
    return { columns, rows, rowCount: rows.length, truncated: body.truncated === true, durationMs: Number(body.durationMs) || 0 };
  }

  async databases(pattern: string): Promise<string[]> {
    const body = await this.request("GET", `/databases?pattern=${encodeURIComponent(pattern)}`);
    return Array.isArray(body.databases) ? body.databases.filter((d): d is string => typeof d === "string") : [];
  }

  async schema(database: string): Promise<OsarhDbSchema> {
    const body = await this.request("GET", `/schema?database=${encodeURIComponent(database)}`);
    const tables = Array.isArray(body.tables) ? (body.tables as OsarhDbSchema["tables"]) : [];
    return { database, tables, truncated: body.truncated === true };
  }
}
