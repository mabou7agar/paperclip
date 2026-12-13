import { and, asc, count, eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { externalDatabaseConnections, externalServers } from "@paperclipai/db";
import { conflict, notFound, unprocessable } from "../../errors.js";
import { logActivity } from "../activity-log.js";
import { CustomerDbSidecarClient } from "./sidecar-client.js";
import type { CustomerDbPushService } from "./sidecar-push.js";
import type { SecretFields } from "./secret-fields.js";
import { MAX_SERVERS_PER_COMPANY, normalizeName, normalizeServerSettings, testFailureMessage } from "./settings.js";
import { SSH_HOST_KEY_FINGERPRINT, generateEd25519SshKey, inspectSshPrivateKey, sshPublicKeyFingerprint } from "./ssh-keys.js";

export type ServerRow = typeof externalServers.$inferSelect;

/** What any API may return about a server. Never a secret value. */
export interface ExternalServerView {
  id: string;
  companyId: string;
  name: string;
  host: string;
  port: number;
  username: string;
  viaServerId: string | null;
  notes: string | null;
  enabled: boolean;
  privateKey: { saved: boolean; publicKey: string | null; fingerprint: string | null };
  hostKey: { pinnedFingerprint: string | null; pinnedAt: string | null; observedFingerprint: string | null; needsConfirmation: boolean };
  status: "draft" | "ready" | "error";
  revision: number;
  lastTest: { at: string | null; status: string | null; message: string | null };
  usedBy: { databases: number; servers: number };
  updatedAt: string;
}

export interface SaveServerInput {
  name?: string;
  host?: string;
  port?: number;
  username?: string;
  /** Reach this server through another of the company's servers (one jump), or null for directly. */
  viaServerId?: string | null;
  notes?: string | null;
  enabled?: boolean;
  /** Paste an existing private key (replaces any saved one). */
  privateKey?: string;
  /** Generate a new ed25519 key pair (replaces any saved one); only the public half is returned. */
  generateKey?: boolean;
  removePrivateKey?: boolean;
}

export interface ServerTestResult {
  ok: boolean;
  code: string;
  message: string;
  hostKeyFingerprint: string | null;
  needsPin: boolean;
  /** The server that failed when it was the jump server rather than this one. */
  failedServerId: string | null;
}

const SECRET_INPUT_KEYS = ["privateKey", "generateKey", "removePrivateKey"];

function publicKeyFingerprint(publicKey: string | null): string | null {
  if (!publicKey) return null;
  const blob = Buffer.from(publicKey.split(/\s+/)[1] ?? "", "base64");
  return blob.length ? sshPublicKeyFingerprint(blob) : null;
}

export function toServerView(row: ServerRow, extra: { keySaved: boolean; usedBy: { databases: number; servers: number } }): ExternalServerView {
  return {
    id: row.id,
    companyId: row.companyId,
    name: row.name,
    host: row.host,
    port: row.port,
    username: row.username,
    viaServerId: row.viaServerId,
    notes: row.notes,
    enabled: row.enabled,
    privateKey: {
      saved: extra.keySaved,
      publicKey: extra.keySaved ? row.publicKey : null,
      fingerprint: extra.keySaved ? publicKeyFingerprint(row.publicKey) : null,
    },
    hostKey: {
      pinnedFingerprint: row.hostKeyFingerprint,
      pinnedAt: row.hostKeyPinnedAt?.toISOString() ?? null,
      observedFingerprint: row.observedHostKeyFingerprint,
      needsConfirmation: Boolean(row.observedHostKeyFingerprint && row.observedHostKeyFingerprint !== row.hostKeyFingerprint),
    },
    status: row.status as ExternalServerView["status"],
    revision: row.revision,
    lastTest: { at: row.lastTestAt?.toISOString() ?? null, status: row.lastTestStatus, message: row.lastTestMessage },
    usedBy: extra.usedBy,
    updatedAt: row.updatedAt.toISOString(),
  };
}

/**
 * Check where a server is reached through. One jump is enough: the jump
 * server must be another server of the same company that is itself reached
 * directly, and a server other servers jump through cannot get a jump of its
 * own. A loop is refused by name.
 */
export function assertServerRoute(
  serverId: string | null,
  viaServerId: string | null,
  servers: ReadonlyArray<Pick<ServerRow, "id" | "viaServerId" | "name">>,
): void {
  if (!viaServerId) return;
  if (serverId && viaServerId === serverId) throw unprocessable("A server cannot be reached through itself");
  const byId = new Map(servers.map((server) => [server.id, server]));
  const via = byId.get(viaServerId);
  if (!via) throw unprocessable("The jump server is not one of this company's servers");
  // Walk the chain from the jump server: reaching this server again is a loop.
  const seen = new Set<string>();
  for (let hop: typeof via | undefined = via; hop; hop = hop.viaServerId ? byId.get(hop.viaServerId) : undefined) {
    if (serverId && hop.id === serverId) throw unprocessable("That would make the servers reach each other in a loop");
    if (seen.has(hop.id)) break;
    seen.add(hop.id);
  }
  if (via.viaServerId) throw unprocessable(`${via.name} is itself reached through another server; only one jump is supported`);
  if (serverId && servers.some((server) => server.viaServerId === serverId))
    throw unprocessable("Other servers are reached through this one, so it must be reached directly");
}

export function externalServerService(db: Db, deps: { secrets: SecretFields; push: CustomerDbPushService; sidecar: Pick<CustomerDbSidecarClient, "testServer"> }) {
  const { secrets, push } = deps;

  async function rows(companyId: string): Promise<ServerRow[]> {
    return db.select().from(externalServers).where(eq(externalServers.companyId, companyId)).orderBy(asc(externalServers.createdAt));
  }

  async function row(companyId: string, id: string): Promise<ServerRow> {
    const [found] = await db.select().from(externalServers).where(and(eq(externalServers.companyId, companyId), eq(externalServers.id, id)));
    if (!found) throw notFound("Server not found");
    return found;
  }

  async function databasesUsing(id: string): Promise<number> {
    const [result] = await db.select({ n: count() }).from(externalDatabaseConnections).where(eq(externalDatabaseConnections.serverId, id));
    return Number(result?.n ?? 0);
  }

  async function views(companyId: string, list: ServerRow[], all?: ServerRow[]): Promise<ExternalServerView[]> {
    const active = await secrets.active(companyId, list.map((server) => server.privateKeySecretId));
    const everyServer = all ?? (await rows(companyId));
    const databaseCounts = new Map<string, number>();
    const usage = await db
      .select({ serverId: externalDatabaseConnections.serverId, n: count() })
      .from(externalDatabaseConnections)
      .where(eq(externalDatabaseConnections.companyId, companyId))
      .groupBy(externalDatabaseConnections.serverId);
    for (const entry of usage) if (entry.serverId) databaseCounts.set(entry.serverId, Number(entry.n));
    return list.map((server) =>
      toServerView(server, {
        keySaved: Boolean(server.privateKeySecretId && active.has(server.privateKeySecretId)),
        usedBy: { databases: databaseCounts.get(server.id) ?? 0, servers: everyServer.filter((other) => other.viaServerId === server.id).length },
      }),
    );
  }

  async function view(server: ServerRow): Promise<ExternalServerView> {
    return (await views(server.companyId, [server]))[0]!;
  }

  async function bump(id: string, patch: Partial<typeof externalServers.$inferInsert>): Promise<ServerRow> {
    const [current] = await db.select({ revision: externalServers.revision }).from(externalServers).where(eq(externalServers.id, id));
    const [updated] = await db
      .update(externalServers)
      .set({ ...patch, revision: (current?.revision ?? 0) + 1, updatedAt: new Date() })
      .where(eq(externalServers.id, id))
      .returning();
    return updated!;
  }

  async function audit(server: { id: string; companyId: string }, action: string, actorUserId: string | null, details: Record<string, unknown>) {
    await logActivity(db, {
      companyId: server.companyId,
      actorType: actorUserId ? "user" : "system",
      actorId: actorUserId ?? "system",
      action,
      entityType: "database_server",
      entityId: server.id,
      details,
    });
  }

  /** Store, replace or remove the private key. Returns the new secret id and public key, and what changed (names only). */
  async function applyKey(companyId: string, current: { secretId: string | null; publicKey: string | null }, input: SaveServerInput, actorUserId: string | null) {
    if (input.privateKey && input.generateKey) throw unprocessable("Paste a private key or generate one, not both");
    let { secretId, publicKey } = current;
    const changed: string[] = [];
    if (input.generateKey) {
      const generated = generateEd25519SshKey();
      secretId = await secrets.store(companyId, secretId, "server_private_key", generated.privateKey, actorUserId);
      publicKey = generated.publicKey;
      changed.push("privateKey:generated");
    } else if (input.privateKey) {
      let inspected: { publicKey: string | null };
      try {
        inspected = inspectSshPrivateKey(input.privateKey);
      } catch (error) {
        throw unprocessable(error instanceof Error ? error.message : "The private key is not valid");
      }
      secretId = await secrets.store(companyId, secretId, "server_private_key", `${input.privateKey.trim()}\n`, actorUserId);
      publicKey = inspected.publicKey;
      changed.push("privateKey:replaced");
    } else if (input.removePrivateKey && secretId) {
      await secrets.remove(secretId);
      secretId = null;
      publicKey = null;
      changed.push("privateKey:removed");
    }
    return { secretId, publicKey, changed };
  }

  const settingFields = (input: SaveServerInput) => Object.keys(input).filter((key) => !SECRET_INPUT_KEYS.includes(key));

  async function update(companyId: string, id: string, input: SaveServerInput, actorUserId: string | null): Promise<ExternalServerView> {
    const existing = await row(companyId, id);
    const settings = normalizeServerSettings(input, existing);
    const name = normalizeName(input.name, existing.name, settings.host);
    const viaServerId = input.viaServerId === undefined ? existing.viaServerId : input.viaServerId;
    if (viaServerId !== existing.viaServerId) assertServerRoute(id, viaServerId, await rows(companyId));
    const key = await applyKey(companyId, { secretId: existing.privateKeySecretId, publicKey: existing.publicKey }, input, actorUserId);
    // Going somewhere else (another host, port or jump) can present a different key: drop the pin.
    const routeChanged = settings.host !== existing.host || settings.port !== existing.port || viaServerId !== existing.viaServerId;
    const connectionChanged = routeChanged || settings.username !== existing.username || key.changed.length > 0;
    let saved: ServerRow;
    try {
      saved = await bump(id, {
        name,
        ...settings,
        viaServerId,
        notes: input.notes === undefined ? existing.notes : input.notes?.trim() || null,
        enabled: input.enabled ?? existing.enabled,
        privateKeySecretId: key.secretId,
        publicKey: key.publicKey,
        status: connectionChanged ? "draft" : existing.status,
        ...(routeChanged ? { hostKeyFingerprint: null, hostKeyPinnedAt: null, hostKeyPinnedByUserId: null, observedHostKeyFingerprint: null } : {}),
      });
    } catch (error) {
      if ((error as { code?: string })?.code === "23505") throw conflict("A server with this name already exists");
      throw error;
    }
    await audit(saved, "database_server.updated", actorUserId, {
      fields: settingFields(input),
      secrets: key.changed,
      ...(routeChanged && existing.hostKeyFingerprint ? { hostKeyPinCleared: true } : {}),
    });
    await push.pushAll("server_updated");
    return view(saved);
  }

  return {
    async list(companyId: string): Promise<ExternalServerView[]> {
      const all = await rows(companyId);
      return views(companyId, all, all);
    },

    async get(companyId: string, id: string): Promise<ExternalServerView> {
      return view(await row(companyId, id));
    },

    async create(companyId: string, input: SaveServerInput, actorUserId: string | null): Promise<ExternalServerView> {
      const all = await rows(companyId);
      if (all.length >= MAX_SERVERS_PER_COMPANY) throw unprocessable(`A company can have at most ${MAX_SERVERS_PER_COMPANY} servers`);
      const settings = normalizeServerSettings(input, null);
      const name = normalizeName(input.name, null, settings.host);
      const viaServerId = input.viaServerId ?? null;
      assertServerRoute(null, viaServerId, all);
      const key = await applyKey(companyId, { secretId: null, publicKey: null }, input, actorUserId);
      let saved: ServerRow;
      try {
        [saved] = (await db
          .insert(externalServers)
          .values({
            companyId,
            name,
            ...settings,
            viaServerId,
            notes: input.notes?.trim() || null,
            enabled: input.enabled ?? true,
            privateKeySecretId: key.secretId,
            publicKey: key.publicKey,
            status: "draft",
            createdByUserId: actorUserId,
          })
          .returning()) as [ServerRow];
      } catch (error) {
        await secrets.remove(key.secretId);
        if ((error as { code?: string })?.code === "23505") throw conflict("A server with this name already exists");
        throw error;
      }
      await audit(saved, "database_server.created", actorUserId, { fields: settingFields(input), secrets: key.changed });
      await push.pushAll("server_created");
      return view(saved);
    },

    update,

    /** Generate a new key pair; only the public half comes back. */
    async generateKey(companyId: string, id: string, actorUserId: string | null): Promise<ExternalServerView> {
      return update(companyId, id, { generateKey: true }, actorUserId);
    },

    /** Remove a server no database and no other server still uses. */
    async remove(companyId: string, id: string, actorUserId: string | null): Promise<{ removed: boolean }> {
      const existing = await row(companyId, id);
      const usedByDatabases = await databasesUsing(id);
      if (usedByDatabases > 0)
        throw conflict(`${usedByDatabases === 1 ? "A database is" : `${usedByDatabases} databases are`} still reached through this server; move or remove ${usedByDatabases === 1 ? "it" : "them"} first`);
      const jumpers = (await rows(companyId)).filter((server) => server.viaServerId === id);
      if (jumpers.length > 0) throw conflict(`Other servers are reached through this one (${jumpers.map((server) => server.name).join(", ")}); change them first`);
      await db.delete(externalServers).where(eq(externalServers.id, id));
      await secrets.remove(existing.privateKeySecretId);
      await audit(existing, "database_server.removed", actorUserId, {});
      await push.pushAll("server_removed");
      return { removed: true };
    },

    /**
     * Push the current set and run an SSH handshake and authentication.
     * Without a pinned key, the key the server presented is recorded for an
     * admin to confirm; databases behind it stay refused until then.
     */
    async test(companyId: string, id: string, actorUserId: string | null): Promise<ServerTestResult> {
      const existing = await row(companyId, id);
      if (!existing.enabled) throw unprocessable("Enable the server before testing it");
      if (!existing.privateKeySecretId || !(await secrets.active(companyId, [existing.privateKeySecretId])).has(existing.privateKeySecretId))
        throw unprocessable("Save or generate the server's SSH key before testing");
      let result: ServerTestResult;
      try {
        await push.push("server_test");
        const tested = await deps.sidecar.testServer(id);
        const needsPin = !existing.hostKeyFingerprint;
        result = {
          ok: true,
          code: needsPin ? "host_key_needs_confirmation" : "ok",
          message: needsPin ? "Signed in. Confirm the server's key to allow databases behind it." : "Signed in.",
          hostKeyFingerprint: tested.hostKeyFingerprint,
          needsPin,
          failedServerId: null,
        };
      } catch (error) {
        const failure = testFailureMessage(error);
        const failedServerId = failure.serverId && failure.serverId !== id ? failure.serverId : null;
        result = {
          ok: false,
          code: failure.code,
          message: failedServerId ? `Through the jump server: ${failure.message}` : failure.message,
          hostKeyFingerprint: null,
          needsPin: false,
          failedServerId,
        };
      }
      await db
        .update(externalServers)
        .set({
          lastTestAt: new Date(),
          lastTestStatus: result.code,
          lastTestMessage: result.message,
          status: result.ok && !result.needsPin ? "ready" : result.ok ? "draft" : "error",
          updatedAt: new Date(),
          ...(result.needsPin && result.hostKeyFingerprint ? { observedHostKeyFingerprint: result.hostKeyFingerprint } : {}),
        })
        .where(eq(externalServers.id, id));
      await audit(existing, "database_server.tested", actorUserId, {
        ok: result.ok,
        code: result.code,
        ...(result.hostKeyFingerprint ? { hostKeyFingerprint: result.hostKeyFingerprint } : {}),
      });
      return result;
    },

    /**
     * An admin confirms the key the last test saw. The test already signed in
     * with it, so the server is ready. A different key later fails closed
     * until re-pinned here.
     */
    async pinHostKey(companyId: string, id: string, fingerprint: string, actorUserId: string | null): Promise<ExternalServerView> {
      const existing = await row(companyId, id);
      if (!SSH_HOST_KEY_FINGERPRINT.test(fingerprint)) throw unprocessable("The host key fingerprint is invalid");
      if (fingerprint !== existing.observedHostKeyFingerprint) throw unprocessable("Pin only the key the last test showed; run a test first");
      const saved = await bump(id, {
        hostKeyFingerprint: fingerprint,
        hostKeyPinnedAt: new Date(),
        hostKeyPinnedByUserId: actorUserId,
        observedHostKeyFingerprint: null,
        status: existing.lastTestStatus === "host_key_needs_confirmation" ? "ready" : existing.status,
      });
      await audit(saved, "database_server.host_key_pinned", actorUserId, { hostKeyFingerprint: fingerprint, replaced: Boolean(existing.hostKeyFingerprint) });
      await push.pushAll("server_host_key_pinned");
      return view(saved);
    },

    /** Drop the pin (after the server's key really changed); databases behind it stop until a new key is confirmed. */
    async unpinHostKey(companyId: string, id: string, actorUserId: string | null): Promise<ExternalServerView> {
      await row(companyId, id);
      const saved = await bump(id, { hostKeyFingerprint: null, hostKeyPinnedAt: null, hostKeyPinnedByUserId: null, status: "draft" });
      await audit(saved, "database_server.host_key_unpinned", actorUserId, {});
      await push.pushAll("server_host_key_unpinned");
      return view(saved);
    },

    rows,
  };
}

export type ExternalServerService = ReturnType<typeof externalServerService>;
