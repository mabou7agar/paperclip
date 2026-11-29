import { readFileSync } from "node:fs";
import path from "node:path";
import { resolvePaperclipInstanceRoot } from "../../home-paths.js";

/**
 * Where the OSARH database sidecar runs and the signing secret shared with it.
 * Read at call time from PAPERCLIP_OSARH_DB_SIDECAR_URL/_SECRET, or from the
 * instance file secrets/osarh-db-sidecar.json ({"url", "secret"}). The
 * database credentials themselves are company secrets, never here.
 */
export interface OsarhDbSidecarConfig {
  url: string;
  secret: string;
}

export class OsarhDbSidecarUnconfiguredError extends Error {
  constructor() {
    super(
      "The database service is not available on this instance: set PAPERCLIP_OSARH_DB_SIDECAR_URL and PAPERCLIP_OSARH_DB_SIDECAR_SECRET, or write secrets/osarh-db-sidecar.json in the instance folder",
    );
    this.name = "OsarhDbSidecarUnconfiguredError";
  }
}

export function parseOsarhDbSidecarConfig(env: Record<string, string | undefined>): OsarhDbSidecarConfig | null {
  const rawUrl = env.PAPERCLIP_OSARH_DB_SIDECAR_URL?.trim();
  const secret = env.PAPERCLIP_OSARH_DB_SIDECAR_SECRET?.trim();
  if (!rawUrl || !secret) return null;
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error("PAPERCLIP_OSARH_DB_SIDECAR_URL must be an http(s) URL");
  }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password || url.search || url.hash)
    throw new Error("PAPERCLIP_OSARH_DB_SIDECAR_URL must be an http(s) URL without credentials, query or fragment");
  if (secret.length < 32) throw new Error("PAPERCLIP_OSARH_DB_SIDECAR_SECRET must be at least 32 characters");
  const config = { url: url.toString().replace(/\/+$/, "") } as OsarhDbSidecarConfig;
  Object.defineProperty(config, "secret", { value: secret, enumerable: false });
  return config;
}

export function osarhDbSidecarFileEnv(
  file = path.join(resolvePaperclipInstanceRoot(), "secrets", "osarh-db-sidecar.json"),
): Record<string, string | undefined> {
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("secrets/osarh-db-sidecar.json is not valid JSON");
  }
  const value = (parsed ?? {}) as { url?: unknown; secret?: unknown };
  return {
    PAPERCLIP_OSARH_DB_SIDECAR_URL: typeof value.url === "string" ? value.url : undefined,
    PAPERCLIP_OSARH_DB_SIDECAR_SECRET: typeof value.secret === "string" ? value.secret : undefined,
  };
}

export function osarhDbSidecarConfig(
  env: Record<string, string | undefined> = process.env,
  fileEnv: () => Record<string, string | undefined> = () => osarhDbSidecarFileEnv(),
): OsarhDbSidecarConfig {
  const config = parseOsarhDbSidecarConfig(env) ?? parseOsarhDbSidecarConfig(fileEnv());
  if (!config) throw new OsarhDbSidecarUnconfiguredError();
  return config;
}

/** The configured sidecar, or null (no throw) for optional start-up work. */
export function optionalOsarhDbSidecarConfig(): OsarhDbSidecarConfig | null {
  try {
    return osarhDbSidecarConfig();
  } catch {
    return null;
  }
}
