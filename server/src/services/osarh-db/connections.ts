import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { companySecrets, externalDatabaseConnections, type ExternalDatabaseConnectionConfig } from "@paperclipai/db";
import { conflict, notFound, unprocessable } from "../../errors.js";
import { logger } from "../../middleware/logger.js";
import { logActivity } from "../activity-log.js";
import { secretService } from "../secrets.js";
import { OsarhDbSidecarClient, OsarhDbSidecarError, type OsarhDbSidecarPush } from "./sidecar-client.js";
import { OsarhDbSidecarUnconfiguredError } from "./sidecar-config.js";
import { SSH_HOST_KEY_FINGERPRINT, generateEd25519SshKey, inspectSshPrivateKey, sshPublicKeyFingerprint } from "./ssh-keys.js";

export const OSARH_DB_PROVIDER = "osarh_mysql" as const;
export const DEFAULT_CENTRAL_DATABASE = "osarh_platform";
export const DEFAULT_TENANT_DATABASE_PATTERN = "^(?:osarh_[a-f0-9]{20,32}|[a-f0-9]{32})$";
export const MAX_STATEMENT_TIMEOUT_MS = 5000;
export const MAX_ROWS = 50;

type ConnectionRow = typeof externalDatabaseConnections.$inferSelect;

/** What any API may return about a connection. Never a secret value. */
export interface DatabaseConnectionView {
  id: string;
  companyId: string;
  provider: typeof OSARH_DB_PROVIDER;
  name: string;
  ssh: { host: string; port: number; username: string };
  mysql: { host: string; port: number; user: string };
  centralDatabase: string;
  tenantDatabasePattern: string;
  statementTimeoutMs: number;
  maxRows: number;
  staffAgentIds: string[];
  sshPrivateKey: { saved: boolean; publicKey: string | null; fingerprint: string | null };
  mysqlPassword: { saved: boolean };
  hostKey: { pinnedFingerprint: string | null; pinnedAt: string | null; observedFingerprint: string | null; needsConfirmation: boolean };
  status: "draft" | "ready" | "error";
  revision: number;
  lastTest: { at: string | null; status: string | null; message: string | null };
  updatedAt: string;
}

export interface SaveDatabaseConnectionInput {
  name?: string;
  ssh?: { host?: string; port?: number; username?: string };
  mysql?: { host?: string; port?: number; user?: string };
  centralDatabase?: string;
  tenantDatabasePattern?: string;
  statementTimeoutMs?: number;
  maxRows?: number;
  staffAgentIds?: string[];
  /** Paste an existing private key (replaces any saved one). */
  sshPrivateKey?: string;
  /** Generate a new ed25519 key pair (replaces any saved one); only the public half is returned. */
  generateSshKey?: boolean;
  removeSshPrivateKey?: boolean;
  mysqlPassword?: string;
  removeMysqlPassword?: boolean;
}

type StoredConfig = ExternalDatabaseConnectionConfig & { staffAgentIds?: string[] };

const HOST = /^[A-Za-z0-9.-]{1,253}$/;
const USER = /^[A-Za-z0-9._@-]{1,64}$/;
const DB_NAME = /^[A-Za-z0-9_$]{1,64}$/;

function stored(row: ConnectionRow): StoredConfig {
  return row.config as StoredConfig;
}

export function toDatabaseConnectionView(row: ConnectionRow, extra: { sshKeySaved: boolean; passwordSaved: boolean; sshKeyFingerprint?: string | null }): DatabaseConnectionView {
  const config = stored(row);
  return {
    id: row.id,
    companyId: row.companyId,
    provider: OSARH_DB_PROVIDER,
    name: row.name,
    ssh: { host: config.ssh.host, port: config.ssh.port, username: config.ssh.username },
    mysql: { host: config.mysql.host, port: config.mysql.port, user: config.mysql.user },
    centralDatabase: config.centralDatabase,
    tenantDatabasePattern: config.tenantDatabasePattern,
    statementTimeoutMs: config.statementTimeoutMs,
    maxRows: config.maxRows,
    staffAgentIds: Array.isArray(config.staffAgentIds) ? config.staffAgentIds : [],
    sshPrivateKey: { saved: extra.sshKeySaved, publicKey: extra.sshKeySaved ? row.sshPublicKey : null, fingerprint: extra.sshKeySaved ? (extra.sshKeyFingerprint ?? null) : null },
    mysqlPassword: { saved: extra.passwordSaved },
    hostKey: {
      pinnedFingerprint: row.sshHostKeyFingerprint,
      pinnedAt: row.sshHostKeyPinnedAt?.toISOString() ?? null,
      observedFingerprint: row.observedHostKeyFingerprint,
      needsConfirmation: Boolean(row.observedHostKeyFingerprint && row.observedHostKeyFingerprint !== row.sshHostKeyFingerprint),
    },
    status: row.status as DatabaseConnectionView["status"],
    revision: row.revision,
    lastTest: { at: row.lastTestAt?.toISOString() ?? null, status: row.lastTestStatus, message: row.lastTestMessage },
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** Normalize and check the non-secret settings. */
export function normalizeConnectionConfig(input: SaveDatabaseConnectionInput, current: StoredConfig | null): StoredConfig {
  const ssh = { ...(current?.ssh ?? { host: "", port: 22, username: "" }), ...(input.ssh ?? {}) };
  const mysql = { ...(current?.mysql ?? { host: "", port: 3306, user: "" }), ...(input.mysql ?? {}) };
  const config: StoredConfig = {
    ssh: { host: String(ssh.host ?? "").trim(), port: Number(ssh.port ?? 22), username: String(ssh.username ?? "").trim() },
    mysql: { host: String(mysql.host ?? "").trim(), port: Number(mysql.port ?? 3306), user: String(mysql.user ?? "").trim() },
    centralDatabase: (input.centralDatabase ?? current?.centralDatabase ?? DEFAULT_CENTRAL_DATABASE).trim(),
    tenantDatabasePattern: (input.tenantDatabasePattern ?? current?.tenantDatabasePattern ?? DEFAULT_TENANT_DATABASE_PATTERN).trim(),
    statementTimeoutMs: input.statementTimeoutMs ?? current?.statementTimeoutMs ?? MAX_STATEMENT_TIMEOUT_MS,
    maxRows: input.maxRows ?? current?.maxRows ?? MAX_ROWS,
    staffAgentIds: [...new Set(input.staffAgentIds ?? current?.staffAgentIds ?? [])],
  };
  if (!HOST.test(config.ssh.host)) throw unprocessable("SSH jump host is required (a host name or IP address)");
  if (!USER.test(config.ssh.username)) throw unprocessable("SSH user is required");
  if (!HOST.test(config.mysql.host)) throw unprocessable("MySQL host is required (as seen from the jump host)");
  if (!USER.test(config.mysql.user)) throw unprocessable("MySQL user is required");
  for (const [label, port] of [["SSH port", config.ssh.port], ["MySQL port", config.mysql.port]] as const)
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw unprocessable(`${label} is invalid`);
  if (!DB_NAME.test(config.centralDatabase)) throw unprocessable("Central database name is invalid");
  if (!/^\^[\s\S]{1,200}\$$/.test(config.tenantDatabasePattern)) throw unprocessable("Tenant database pattern must be an anchored regular expression (^...$)");
  try {
    new RegExp(config.tenantDatabasePattern);
  } catch {
    throw unprocessable("Tenant database pattern is not a valid regular expression");
  }
  if (!Number.isInteger(config.statementTimeoutMs) || config.statementTimeoutMs < 500 || config.statementTimeoutMs > MAX_STATEMENT_TIMEOUT_MS)
    throw unprocessable(`Statement timeout must be between 500 and ${MAX_STATEMENT_TIMEOUT_MS} ms`);
  if (!Number.isInteger(config.maxRows) || config.maxRows < 1 || config.maxRows > MAX_ROWS) throw unprocessable(`Row cap must be between 1 and ${MAX_ROWS}`);
  if (config.staffAgentIds!.length > 50 || config.staffAgentIds!.some((id) => !/^[0-9a-f-]{36}$/i.test(id))) throw unprocessable("Staff agents must be agent ids");
  return config;
}

/** Safe, fixed wording for a failed test; never a secret or a raw driver message. */
export function testFailureMessage(error: unknown): { code: string; message: string } {
  if (error instanceof OsarhDbSidecarUnconfiguredError)
    return { code: "sidecar_unconfigured", message: "The database service is not set up on this instance." };
  if (error instanceof OsarhDbSidecarError) {
    const messages: Record<string, string> = {
      unavailable: "The database service did not answer.",
      unauthorized: "The database service refused Paperclip's signature.",
      host_key_mismatch: "The jump host's key changed since it was pinned. Check the server, then re-pin the key.",
      host_key_unpinned: "Confirm the jump host's key first.",
      ssh_auth_failed: "The jump host refused the SSH key. Add the public key to the jump user's authorized_keys.",
      ssh_timeout: "The jump host did not answer in time.",
      ssh_unavailable: "Could not reach the jump host.",
      tunnel_failed: "The jump host could not reach the database.",
      mysql_access_denied: "The database refused the login.",
      mysql_unavailable: "The database did not answer.",
      database_not_found: "The central database does not exist.",
      config_invalid: "The connection settings were refused by the database service.",
      unconfigured: "The database service has no connection yet.",
    };
    return { code: error.code, message: messages[error.code] ?? "The connection test failed." };
  }
  return { code: "failed", message: "The connection test failed." };
}

export function databaseConnectionService(db: Db, deps: { sidecar?: OsarhDbSidecarClient } = {}) {
  const secrets = secretService(db);
  const sidecar = deps.sidecar ?? new OsarhDbSidecarClient();
  /** Revisions the sidecar holds, per connection id, as far as this process knows. */
  const pushed = new Map<string, number>();

  async function row(companyId: string): Promise<ConnectionRow | null> {
    return db
      .select()
      .from(externalDatabaseConnections)
      .where(and(eq(externalDatabaseConnections.companyId, companyId), eq(externalDatabaseConnections.provider, OSARH_DB_PROVIDER)))
      .then((rows) => rows[0] ?? null);
  }

  async function secretState(row: ConnectionRow) {
    const ids = [row.sshPrivateKeySecretId, row.mysqlPasswordSecretId].filter((id): id is string => Boolean(id));
    const active = ids.length
      ? new Set(
          (await db
            .select({ id: companySecrets.id })
            .from(companySecrets)
            .where(and(eq(companySecrets.companyId, row.companyId), inArray(companySecrets.id, ids), eq(companySecrets.status, "active"))))
            .map((secret) => secret.id),
        )
      : new Set<string>();
    return {
      sshKeySaved: Boolean(row.sshPrivateKeySecretId && active.has(row.sshPrivateKeySecretId)),
      passwordSaved: Boolean(row.mysqlPasswordSecretId && active.has(row.mysqlPasswordSecretId)),
    };
  }

  async function view(row: ConnectionRow): Promise<DatabaseConnectionView> {
    const state = await secretState(row);
    const blob = row.sshPublicKey ? Buffer.from(row.sshPublicKey.split(/\s+/)[1] ?? "", "base64") : Buffer.alloc(0);
    return toDatabaseConnectionView(row, { ...state, sshKeyFingerprint: blob.length ? sshPublicKeyFingerprint(blob) : null });
  }

  async function storeSecret(companyId: string, existingId: string | null, field: "ssh_private_key" | "mysql_password", value: string, actorUserId: string | null) {
    if (existingId) {
      try {
        await secrets.rotate(existingId, { value }, { userId: actorUserId ?? undefined });
        return existingId;
      } catch (error) {
        logger.warn({ field, err: error instanceof Error ? error.name : "error" }, "database connection secret rotation failed; storing a new secret");
      }
    }
    const suffix = randomUUID();
    const created = await secrets.create(
      companyId,
      {
        name: `database.osarh.${field}.${suffix.slice(0, 8)}`,
        key: `DATABASE_OSARH_${field.toUpperCase()}_${suffix.replaceAll("-", "_")}`.toUpperCase(),
        provider: "local_encrypted",
        managedMode: "paperclip_managed",
        value,
        description: field === "ssh_private_key" ? "SSH private key for the OSARH database tunnel" : "Password of the read-only OSARH database user",
      },
      { userId: actorUserId ?? undefined },
    );
    if (existingId) await secrets.remove(existingId).catch(() => undefined);
    return created.id as string;
  }

  async function resolvePush(row: ConnectionRow): Promise<OsarhDbSidecarPush | null> {
    if (!row.sshPrivateKeySecretId || !row.mysqlPasswordSecretId) return null;
    const config = stored(row);
    const [privateKey, password] = await Promise.all([
      secrets.resolveSecretValue(row.companyId, row.sshPrivateKeySecretId, "latest"),
      secrets.resolveSecretValue(row.companyId, row.mysqlPasswordSecretId, "latest"),
    ]);
    return {
      connectionId: row.id,
      revision: `${row.revision}`,
      ssh: { host: config.ssh.host, port: config.ssh.port, username: config.ssh.username, privateKey, hostKeyFingerprint: row.sshHostKeyFingerprint },
      mysql: { host: config.mysql.host, port: config.mysql.port, user: config.mysql.user, password },
      centralDatabase: config.centralDatabase,
      tenantDatabasePattern: config.tenantDatabasePattern,
      limits: { statementTimeoutMs: config.statementTimeoutMs, maxRows: config.maxRows },
    };
  }

  /** Push one connection to the sidecar's memory. Returns false when it is incomplete. */
  async function push(row: ConnectionRow): Promise<boolean> {
    const payload = await resolvePush(row);
    if (!payload) return false;
    await sidecar.pushConfig(payload);
    pushed.set(row.id, row.revision);
    return true;
  }

  async function bump(id: string, patch: Partial<typeof externalDatabaseConnections.$inferInsert>) {
    const [current] = await db.select({ revision: externalDatabaseConnections.revision }).from(externalDatabaseConnections).where(eq(externalDatabaseConnections.id, id));
    const [updated] = await db
      .update(externalDatabaseConnections)
      .set({ ...patch, revision: (current?.revision ?? 0) + 1, updatedAt: new Date() })
      .where(eq(externalDatabaseConnections.id, id))
      .returning();
    return updated!;
  }

  async function audit(row: { id: string; companyId: string }, action: string, actorUserId: string | null, details: Record<string, unknown>) {
    await logActivity(db, {
      companyId: row.companyId,
      actorType: actorUserId ? "user" : "system",
      actorId: actorUserId ?? "system",
      action,
      entityType: "database_connection",
      entityId: row.id,
      details: { provider: OSARH_DB_PROVIDER, ...details },
    });
  }

  return {
    async get(companyId: string): Promise<DatabaseConnectionView | null> {
      const current = await row(companyId);
      return current ? view(current) : null;
    },

    /**
     * Create or update. Secrets go to the company secret store; the response
     * carries at most the public half of a generated key.
     */
    async save(companyId: string, input: SaveDatabaseConnectionInput, actorUserId: string | null): Promise<DatabaseConnectionView> {
      if (input.sshPrivateKey && input.generateSshKey) throw unprocessable("Paste a private key or generate one, not both");
      const existing = await row(companyId);
      const config = normalizeConnectionConfig(input, existing ? stored(existing) : null);
      const name = (input.name ?? existing?.name ?? "OSARH database").trim().slice(0, 120) || "OSARH database";
      let sshKeyId = existing?.sshPrivateKeySecretId ?? null;
      let passwordId = existing?.mysqlPasswordSecretId ?? null;
      let publicKey = existing?.sshPublicKey ?? null;
      const changedSecrets: string[] = [];
      if (input.generateSshKey) {
        const generated = generateEd25519SshKey();
        sshKeyId = await storeSecret(companyId, sshKeyId, "ssh_private_key", generated.privateKey, actorUserId);
        publicKey = generated.publicKey;
        changedSecrets.push("sshPrivateKey:generated");
      } else if (input.sshPrivateKey) {
        let inspected: { publicKey: string | null };
        try {
          inspected = inspectSshPrivateKey(input.sshPrivateKey);
        } catch (error) {
          throw unprocessable(error instanceof Error ? error.message : "The private key is not valid");
        }
        sshKeyId = await storeSecret(companyId, sshKeyId, "ssh_private_key", `${input.sshPrivateKey.trim()}\n`, actorUserId);
        publicKey = inspected.publicKey;
        changedSecrets.push("sshPrivateKey:replaced");
      } else if (input.removeSshPrivateKey && sshKeyId) {
        await secrets.remove(sshKeyId);
        sshKeyId = null;
        publicKey = null;
        changedSecrets.push("sshPrivateKey:removed");
      }
      if (input.mysqlPassword !== undefined && input.mysqlPassword !== "") {
        if (input.mysqlPassword.length > 512) throw unprocessable("The password is too long");
        passwordId = await storeSecret(companyId, passwordId, "mysql_password", input.mysqlPassword, actorUserId);
        changedSecrets.push("mysqlPassword:replaced");
      } else if (input.removeMysqlPassword && passwordId) {
        await secrets.remove(passwordId);
        passwordId = null;
        changedSecrets.push("mysqlPassword:removed");
      }
      const settingFields = Object.keys(input).filter((key) => !["sshPrivateKey", "mysqlPassword", "generateSshKey", "removeSshPrivateKey", "removeMysqlPassword"].includes(key));
      // A new jump host can present a different key: changing where the tunnel goes drops the pin.
      const hostChanged = existing && (stored(existing).ssh.host !== config.ssh.host || stored(existing).ssh.port !== config.ssh.port);
      // Only a change to where or how it connects needs a new test; naming staff agents does not.
      const { staffAgentIds: _nextStaff, ...nextConnection } = config;
      const { staffAgentIds: _currentStaff, ...currentConnection } = existing ? stored(existing) : ({} as StoredConfig);
      const connectionChanged = !existing || changedSecrets.length > 0 || JSON.stringify(nextConnection) !== JSON.stringify(currentConnection);
      let saved: ConnectionRow;
      if (!existing) {
        try {
          [saved] = await db
            .insert(externalDatabaseConnections)
            .values({
              companyId,
              provider: OSARH_DB_PROVIDER,
              name,
              config,
              sshPrivateKeySecretId: sshKeyId,
              mysqlPasswordSecretId: passwordId,
              sshPublicKey: publicKey,
              status: "draft",
              createdByUserId: actorUserId,
            })
            .returning() as [ConnectionRow];
        } catch (error) {
          if ((error as { code?: string })?.code === "23505") throw conflict("This company already has a database connection");
          throw error;
        }
      } else {
        saved = await bump(existing.id, {
          name,
          config,
          sshPrivateKeySecretId: sshKeyId,
          mysqlPasswordSecretId: passwordId,
          sshPublicKey: publicKey,
          status: connectionChanged ? "draft" : existing.status,
          ...(hostChanged ? { sshHostKeyFingerprint: null, sshHostKeyPinnedAt: null, sshHostKeyPinnedByUserId: null, observedHostKeyFingerprint: null } : {}),
        });
      }
      await audit(saved, existing ? "database_connection.updated" : "database_connection.created", actorUserId, {
        fields: settingFields,
        secrets: changedSecrets,
        ...(hostChanged ? { hostKeyPinCleared: true } : {}),
      });
      await push(saved).catch((error) => {
        logger.warn({ connectionId: saved.id, code: error instanceof OsarhDbSidecarError ? error.code : "error" }, "database connection was saved but not pushed to the database service");
      });
      return view(saved);
    },

    async remove(companyId: string, actorUserId: string | null): Promise<{ removed: boolean }> {
      const existing = await row(companyId);
      if (!existing) return { removed: false };
      for (const id of [existing.sshPrivateKeySecretId, existing.mysqlPasswordSecretId]) {
        if (id) await secrets.remove(id).catch(() => undefined);
      }
      await db.delete(externalDatabaseConnections).where(eq(externalDatabaseConnections.id, existing.id));
      pushed.delete(existing.id);
      await sidecar.clearConfig().catch(() => undefined);
      await audit(existing, "database_connection.removed", actorUserId, {});
      return { removed: true };
    },

    /**
     * Push the connection and connect through the tunnel. Without a pinned
     * host key, the key the jump host presented is recorded for an admin to
     * confirm; queries stay refused until then.
     */
    async test(companyId: string, actorUserId: string | null) {
      const existing = await row(companyId);
      if (!existing) throw notFound("No database connection is configured");
      const payload = await resolvePush(existing);
      if (!payload) throw unprocessable("Save the SSH private key and the MySQL password before testing");
      let result: { ok: boolean; code: string; message: string; hostKeyFingerprint: string | null; needsPin: boolean; serverVersion: string | null };
      try {
        await sidecar.pushConfig(payload);
        pushed.set(existing.id, existing.revision);
        const tested = await sidecar.test();
        const needsPin = !existing.sshHostKeyFingerprint;
        result = {
          ok: true,
          code: needsPin ? "host_key_needs_confirmation" : "ok",
          message: needsPin ? "Connected. Confirm the jump host's key to allow queries." : "Connected.",
          hostKeyFingerprint: tested.hostKeyFingerprint,
          needsPin,
          serverVersion: tested.serverVersion || null,
        };
      } catch (error) {
        const failure = testFailureMessage(error);
        result = { ok: false, code: failure.code, message: failure.message, hostKeyFingerprint: null, needsPin: false, serverVersion: null };
      }
      const patch: Partial<typeof externalDatabaseConnections.$inferInsert> = {
        lastTestAt: new Date(),
        lastTestStatus: result.code,
        lastTestMessage: result.message,
        status: result.ok && !result.needsPin ? "ready" : result.ok ? "draft" : "error",
        updatedAt: new Date(),
        ...(result.needsPin && result.hostKeyFingerprint ? { observedHostKeyFingerprint: result.hostKeyFingerprint } : {}),
      };
      await db.update(externalDatabaseConnections).set(patch).where(eq(externalDatabaseConnections.id, existing.id));
      await audit(existing, "database_connection.tested", actorUserId, {
        ok: result.ok,
        code: result.code,
        ...(result.hostKeyFingerprint ? { hostKeyFingerprint: result.hostKeyFingerprint } : {}),
      });
      return result;
    },

    /** An admin confirms the key the last test saw. A different key later fails closed until re-pinned here. */
    async pinHostKey(companyId: string, fingerprint: string, actorUserId: string | null): Promise<DatabaseConnectionView> {
      const existing = await row(companyId);
      if (!existing) throw notFound("No database connection is configured");
      if (!SSH_HOST_KEY_FINGERPRINT.test(fingerprint)) throw unprocessable("The host key fingerprint is invalid");
      if (fingerprint !== existing.observedHostKeyFingerprint)
        throw unprocessable("Pin only the key the last connection test showed; run a test first");
      const saved = await bump(existing.id, {
        sshHostKeyFingerprint: fingerprint,
        sshHostKeyPinnedAt: new Date(),
        sshHostKeyPinnedByUserId: actorUserId,
        observedHostKeyFingerprint: null,
      });
      await audit(saved, "database_connection.host_key_pinned", actorUserId, { hostKeyFingerprint: fingerprint, replaced: Boolean(existing.sshHostKeyFingerprint) });
      await push(saved).catch(() => undefined);
      return view(saved);
    },

    /** Drop the pin (after the jump host's key really changed); queries stop until a new key is confirmed. */
    async unpinHostKey(companyId: string, actorUserId: string | null): Promise<DatabaseConnectionView> {
      const existing = await row(companyId);
      if (!existing) throw notFound("No database connection is configured");
      const saved = await bump(existing.id, { sshHostKeyFingerprint: null, sshHostKeyPinnedAt: null, sshHostKeyPinnedByUserId: null, status: "draft" });
      await audit(saved, "database_connection.host_key_unpinned", actorUserId, {});
      await push(saved).catch(() => undefined);
      return view(saved);
    },

    /** The ready connection for queries, pushed to the sidecar if this process has not pushed this revision yet. */
    async readyConnection(companyId: string): Promise<ConnectionRow> {
      const existing = await row(companyId);
      if (!existing || existing.status !== "ready" || !existing.sshHostKeyFingerprint)
        throw unprocessable("The database connection is not ready", { code: "database_connection_not_ready" });
      if (pushed.get(existing.id) !== existing.revision) await push(existing);
      return existing;
    },

    /** Re-push after the sidecar reported it holds nothing (restart). */
    async repush(companyId: string): Promise<boolean> {
      const existing = await row(companyId);
      if (!existing) return false;
      pushed.delete(existing.id);
      return push(existing);
    },

    /**
     * Push the connection the sidecar should hold (on start and when the
     * sidecar asks). The sidecar holds one connection: the most recently
     * updated complete one.
     */
    async pushAll(reason: string): Promise<number> {
      const rows = await db.select().from(externalDatabaseConnections).orderBy(asc(externalDatabaseConnections.updatedAt));
      const candidates = rows.filter((r) => r.sshPrivateKeySecretId && r.mysqlPasswordSecretId);
      const latest = candidates.at(-1);
      if (!latest) return 0;
      try {
        await push(latest);
        logger.info({ reason, connectionId: latest.id }, "pushed the database connection to the database service");
        return 1;
      } catch (error) {
        logger.warn({ reason, code: error instanceof OsarhDbSidecarError ? error.code : error instanceof OsarhDbSidecarUnconfiguredError ? "sidecar_unconfigured" : "error" }, "could not push the database connection");
        return 0;
      }
    },

    staffAgentIds(row: ConnectionRow): string[] {
      const ids = stored(row).staffAgentIds;
      return Array.isArray(ids) ? ids : [];
    },

    config(row: ConnectionRow): StoredConfig {
      return stored(row);
    },

    sidecar,
  };
}

export type DatabaseConnectionService = ReturnType<typeof databaseConnectionService>;
