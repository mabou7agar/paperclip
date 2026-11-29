import { osarhDbSidecarConfig, type OsarhDbSidecarConfig } from "./sidecar-config.js";
import { osarhDbSignedHeaders } from "./signature.js";

/** One server as pushed to the sidecar's memory. Secrets travel only on the internal network. */
export interface OsarhDbSidecarServer {
  id: string;
  host: string;
  port: number;
  username: string;
  privateKey: string;
  hostKeyFingerprint: string | null;
  viaServerId: string | null;
}

/** One database as pushed to the sidecar's memory; reached through `serverId`, or directly when null. */
export interface OsarhDbSidecarDatabase {
  id: string;
  engine: "mysql";
  serverId: string | null;
  host: string;
  port: number;
  user: string;
  password: string;
  centralDatabase: string;
  tenantDatabasePattern: string;
  limits: { statementTimeoutMs: number; maxRows: number };
}

/** The full set the sidecar should hold. A push older than the one it holds is ignored. */
export interface OsarhDbSidecarPush {
  version: number;
  servers: OsarhDbSidecarServer[];
  databases: OsarhDbSidecarDatabase[];
}

export type OsarhDbCell = string | number | boolean | null;

export interface OsarhDbQueryResult {
  columns: string[];
  rows: OsarhDbCell[][];
  rowCount: number;
  truncated: boolean;
  durationMs: number;
}

export interface OsarhDbServerTestResult {
  ok: true;
  hostKeyFingerprint: string | null;
  pinned: boolean;
}

export interface OsarhDbDatabaseTestResult {
  ok: true;
  serverVersion: string;
  databaseCount: number | null;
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
    /** The server (hop) that failed, when the sidecar named one. */
    readonly serverId?: string,
  ) {
    super(message);
    this.name = "OsarhDbSidecarError";
  }
}

const SAFE_CODE = /^[a-z_]{1,64}$/;
const SAFE_ID = /^[A-Za-z0-9-]{8,64}$/;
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
      const serverId = typeof value?.serverId === "string" && SAFE_ID.test(value.serverId) ? value.serverId : undefined;
      throw new OsarhDbSidecarError(code, message, response.status, serverId);
    }
    if (!value || typeof value !== "object") throw new OsarhDbSidecarError("invalid_response", "The database service returned an invalid response");
    return value;
  }

  async health(): Promise<{ configured: boolean; version: number | null; servers: number; databases: number }> {
    const body = await this.request("GET", "/health");
    return {
      configured: body.configured === true,
      version: typeof body.version === "number" ? body.version : null,
      servers: Number(body.servers) || 0,
      databases: Number(body.databases) || 0,
    };
  }

  /** Replace the sidecar's full set. `applied` is false when the sidecar already holds a newer version. */
  async pushConfig(config: OsarhDbSidecarPush): Promise<{ applied: boolean; version: number | null }> {
    const body = await this.request("POST", "/config", config);
    return { applied: body.applied !== false, version: typeof body.version === "number" ? body.version : null };
  }

  async clearConfig(): Promise<void> {
    await this.request("DELETE", "/config");
  }

  /** SSH handshake and authentication with one server; reports the key it presented. */
  async testServer(serverId: string): Promise<OsarhDbServerTestResult> {
    const body = await this.request("POST", `/servers/${encodeURIComponent(serverId)}/test`, undefined, 30_000);
    return {
      ok: true,
      hostKeyFingerprint: typeof body.hostKeyFingerprint === "string" && FINGERPRINT.test(body.hostKeyFingerprint) ? body.hostKeyFingerprint : null,
      pinned: body.pinned === true,
    };
  }

  /** Connect to one database (through its server), SELECT 1 and count the databases it knows. */
  async testDatabase(databaseId: string): Promise<OsarhDbDatabaseTestResult> {
    const body = await this.request("POST", `/databases/${encodeURIComponent(databaseId)}/test`, undefined, 30_000);
    const count = Number(body.databaseCount);
    return {
      ok: true,
      serverVersion: typeof body.serverVersion === "string" ? body.serverVersion.slice(0, 64) : "",
      databaseCount: Number.isInteger(count) && count >= 0 ? count : null,
    };
  }

  async query(input: { databaseId: string; database: string; sql: string; params?: Array<string | number | boolean | null>; timeoutMs: number; maxRows: number }): Promise<OsarhDbQueryResult> {
    const body = await this.request("POST", "/query", input, input.timeoutMs + 15_000);
    const columns = Array.isArray(body.columns) ? body.columns.map((c) => String(c)) : [];
    const rows = Array.isArray(body.rows)
      ? body.rows.slice(0, input.maxRows).map((row) => (Array.isArray(row) ? row.map(cell) : []))
      : [];
    return { columns, rows, rowCount: rows.length, truncated: body.truncated === true, durationMs: Number(body.durationMs) || 0 };
  }

  async databases(databaseId: string, pattern: string): Promise<string[]> {
    const body = await this.request("GET", `/databases?databaseId=${encodeURIComponent(databaseId)}&pattern=${encodeURIComponent(pattern)}`);
    return Array.isArray(body.databases) ? body.databases.filter((d): d is string => typeof d === "string") : [];
  }

  async schema(databaseId: string, database: string): Promise<OsarhDbSchema> {
    const body = await this.request("GET", `/schema?databaseId=${encodeURIComponent(databaseId)}&database=${encodeURIComponent(database)}`);
    const tables = Array.isArray(body.tables) ? (body.tables as OsarhDbSchema["tables"]) : [];
    return { database, tables, truncated: body.truncated === true };
  }
}
