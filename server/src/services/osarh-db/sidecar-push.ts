import { asc, eq } from "drizzle-orm";
import { externalDatabaseConnections, externalServers, type Db } from "@paperclipai/db";
import { logger } from "../../middleware/logger.js";
import { OsarhDbSidecarClient, OsarhDbSidecarError, type OsarhDbSidecarDatabase, type OsarhDbSidecarPush, type OsarhDbSidecarServer } from "./sidecar-client.js";
import { OsarhDbSidecarUnconfiguredError } from "./sidecar-config.js";
import type { SecretFields } from "./secret-fields.js";
import { databaseConnectionSettings } from "./settings.js";

type SidecarPort = Pick<OsarhDbSidecarClient, "pushConfig">;

function pushErrorCode(error: unknown): string {
  if (error instanceof OsarhDbSidecarError) return error.code;
  if (error instanceof OsarhDbSidecarUnconfiguredError) return "sidecar_unconfigured";
  return "error";
}

/**
 * Builds and pushes the full set of servers and databases the database
 * service should hold, across every company: enabled servers that have a
 * private key (with their pinned host key and jump server) and enabled
 * databases that have a password (with their server). Each push carries a
 * version taken before the rows are read, so a push that read older rows
 * always carries an older version and the sidecar ignores it.
 */
export function osarhDbPushService(db: Db, deps: { sidecar: SidecarPort; secrets: SecretFields; now?: () => number }) {
  const now = deps.now ?? Date.now;
  let lastVersion = 0;

  function nextVersion(): number {
    lastVersion = Math.max(now(), lastVersion + 1);
    return lastVersion;
  }

  async function buildPayload(): Promise<OsarhDbSidecarPush> {
    const version = nextVersion();
    const [serverRows, databaseRows] = await Promise.all([
      db.select().from(externalServers).where(eq(externalServers.enabled, true)).orderBy(asc(externalServers.createdAt)),
      db.select().from(externalDatabaseConnections).where(eq(externalDatabaseConnections.enabled, true)).orderBy(asc(externalDatabaseConnections.createdAt)),
    ]);
    const servers: OsarhDbSidecarServer[] = [];
    for (const row of serverRows) {
      if (!row.privateKeySecretId) continue;
      try {
        servers.push({
          id: row.id,
          host: row.host,
          port: row.port,
          username: row.username,
          privateKey: await deps.secrets.resolve(row.companyId, row.privateKeySecretId),
          hostKeyFingerprint: row.hostKeyFingerprint,
          viaServerId: row.viaServerId,
        });
      } catch (error) {
        // Never the value or the driver text: only which server was left out.
        logger.warn({ serverId: row.id, err: error instanceof Error ? error.name : "error" }, "server left out of the database service push: its key could not be read");
      }
    }
    const databases: OsarhDbSidecarDatabase[] = [];
    for (const row of databaseRows) {
      if (!row.passwordSecretId) continue;
      const settings = databaseConnectionSettings(row);
      try {
        databases.push({
          id: row.id,
          engine: "mysql",
          serverId: row.serverId,
          host: settings.connection.host,
          port: settings.connection.port,
          user: settings.connection.user,
          password: await deps.secrets.resolve(row.companyId, row.passwordSecretId),
          centralDatabase: settings.centralDatabase,
          tenantDatabasePattern: settings.tenantDatabasePattern,
          limits: { statementTimeoutMs: settings.statementTimeoutMs, maxRows: settings.maxRows },
        });
      } catch (error) {
        logger.warn({ databaseId: row.id, err: error instanceof Error ? error.name : "error" }, "database left out of the database service push: its password could not be read");
      }
    }
    return { version, servers, databases };
  }

  /** Push the full set; throws the sidecar's error (callers that test need it). */
  async function push(reason: string): Promise<{ applied: boolean; servers: number; databases: number }> {
    const payload = await buildPayload();
    const result = await deps.sidecar.pushConfig(payload);
    logger.info({ reason, version: payload.version, applied: result.applied, servers: payload.servers.length, databases: payload.databases.length },
      "pushed servers and databases to the database service");
    return { applied: result.applied, servers: payload.servers.length, databases: payload.databases.length };
  }

  return {
    buildPayload,
    push,
    /** Push without throwing (after a change, on start, when the sidecar asks). Returns how many databases went. */
    async pushAll(reason: string): Promise<number> {
      try {
        return (await push(reason)).databases;
      } catch (error) {
        logger.warn({ reason, code: pushErrorCode(error) }, "could not push servers and databases to the database service");
        return 0;
      }
    },
  };
}

export type OsarhDbPushService = ReturnType<typeof osarhDbPushService>;
