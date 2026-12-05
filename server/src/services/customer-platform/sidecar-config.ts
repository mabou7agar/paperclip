import { readFileSync } from "node:fs";
import path from "node:path";
import { resolvePaperclipInstanceRoot } from "../../home-paths.js";

/**
 * Where the customer database sidecar runs and the signing secret shared with it.
 * Read at call time from PAPERCLIP_CUSTOMER_DB_SIDECAR_URL/_SECRET (the older
 * PAPERCLIP_OSARH_DB_SIDECAR_* names are still accepted), or from the
 * instance file secrets/customer-db-sidecar.json ({"url", "secret"}; the older
 * secrets/osarh-db-sidecar.json is read when the new file is absent). The
 * database credentials themselves are company secrets, never here.
 */
export interface CustomerDbSidecarConfig {
  url: string;
  secret: string;
}

export class CustomerDbSidecarUnconfiguredError extends Error {
  constructor() {
    super(
      "The database service is not available on this instance: set PAPERCLIP_CUSTOMER_DB_SIDECAR_URL and PAPERCLIP_CUSTOMER_DB_SIDECAR_SECRET, or write secrets/customer-db-sidecar.json in the instance folder",
    );
    this.name = "CustomerDbSidecarUnconfiguredError";
  }
}

export function parseCustomerDbSidecarConfig(env: Record<string, string | undefined>): CustomerDbSidecarConfig | null {
  const generic = Boolean(env.PAPERCLIP_CUSTOMER_DB_SIDECAR_URL?.trim() || env.PAPERCLIP_CUSTOMER_DB_SIDECAR_SECRET?.trim());
  const rawUrl = (generic ? env.PAPERCLIP_CUSTOMER_DB_SIDECAR_URL : env.PAPERCLIP_OSARH_DB_SIDECAR_URL)?.trim();
  const secret = (generic ? env.PAPERCLIP_CUSTOMER_DB_SIDECAR_SECRET : env.PAPERCLIP_OSARH_DB_SIDECAR_SECRET)?.trim();
  if (!rawUrl || !secret) return null;
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error("PAPERCLIP_CUSTOMER_DB_SIDECAR_URL must be an http(s) URL");
  }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password || url.search || url.hash)
    throw new Error("PAPERCLIP_CUSTOMER_DB_SIDECAR_URL must be an http(s) URL without credentials, query or fragment");
  if (secret.length < 32) throw new Error("PAPERCLIP_CUSTOMER_DB_SIDECAR_SECRET must be at least 32 characters");
  const config = { url: url.toString().replace(/\/+$/, "") } as CustomerDbSidecarConfig;
  Object.defineProperty(config, "secret", { value: secret, enumerable: false });
  return config;
}

export const CUSTOMER_DB_SIDECAR_FILE = "customer-db-sidecar.json";
/** Older instance file name, read only when {@link CUSTOMER_DB_SIDECAR_FILE} does not exist. */
export const LEGACY_CUSTOMER_DB_SIDECAR_FILE = "osarh-db-sidecar.json";

export function customerDbSidecarFileEnv(
  file: string | readonly string[] = [CUSTOMER_DB_SIDECAR_FILE, LEGACY_CUSTOMER_DB_SIDECAR_FILE]
    .map((name) => path.join(resolvePaperclipInstanceRoot(), "secrets", name)),
): Record<string, string | undefined> {
  let raw: string | null = null;
  let found = "";
  for (const candidate of typeof file === "string" ? [file] : file) {
    try {
      raw = readFileSync(candidate, "utf8");
      found = path.basename(candidate);
      break;
    } catch {
      // try the next name
    }
  }
  if (raw === null) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`secrets/${found} is not valid JSON`);
  }
  const value = (parsed ?? {}) as { url?: unknown; secret?: unknown };
  return {
    PAPERCLIP_CUSTOMER_DB_SIDECAR_URL: typeof value.url === "string" ? value.url : undefined,
    PAPERCLIP_CUSTOMER_DB_SIDECAR_SECRET: typeof value.secret === "string" ? value.secret : undefined,
  };
}

export function customerDbSidecarConfig(
  env: Record<string, string | undefined> = process.env,
  fileEnv: () => Record<string, string | undefined> = () => customerDbSidecarFileEnv(),
): CustomerDbSidecarConfig {
  const config = parseCustomerDbSidecarConfig(env) ?? parseCustomerDbSidecarConfig(fileEnv());
  if (!config) throw new CustomerDbSidecarUnconfiguredError();
  return config;
}

/** The configured sidecar, or null (no throw) for optional start-up work. */
export function optionalCustomerDbSidecarConfig(): CustomerDbSidecarConfig | null {
  try {
    return customerDbSidecarConfig();
  } catch {
    return null;
  }
}
