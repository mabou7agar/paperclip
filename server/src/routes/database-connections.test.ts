import express, { type Request } from "express";
import type { Db } from "@paperclipai/db";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { errorHandler } from "../middleware/index.js";
import { customerDbSignedHeaders } from "../services/customer-platform/signature.js";

vi.mock("./connection-management-authz.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./connection-management-authz.js")>()),
  connectionManagementGuard: () => () => (_req: unknown, _res: unknown, next: () => void) => next(),
  connectionRequestUserId: (req: { actor?: { userId?: string } }) => req.actor?.userId ?? null,
}));

const { databaseConnectionRoutes, customerDbSidecarCallbackRoutes } = await import("./database-connections.js");

const COMPANY = "11111111-1111-4111-8111-111111111111";
const SERVER = "22222222-2222-4222-8222-222222222222";
const DATABASE = "33333333-3333-4333-8333-333333333333";
const PASSWORD = "mysql-password-never-returned";
const PRIVATE_KEY = "-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\n-----END OPENSSH PRIVATE KEY-----";
const FINGERPRINT = `SHA256:${"A".repeat(43)}`;
const serverView = {
  id: SERVER, companyId: COMPANY, name: "Bastion", host: "jump.example.com", port: 22, username: "tunnel", viaServerId: null, notes: null, enabled: true,
  privateKey: { saved: true, publicKey: "ssh-ed25519 AAAA paperclip-database-tunnel", fingerprint: null },
  hostKey: { pinnedFingerprint: null, pinnedAt: null, observedFingerprint: null, needsConfirmation: false },
  status: "draft", revision: 1, lastTest: { at: null, status: null, message: null }, usedBy: { databases: 0, servers: 0 }, updatedAt: "2026-11-29T00:00:00Z",
};
const databaseView = {
  id: DATABASE, companyId: COMPANY, provider: "osarh_mysql", engine: "mysql", name: "OSARH", serverId: SERVER, host: "10.0.0.5", port: 3306, user: "ro",
  centralDatabase: "platform", tenantDatabasePattern: "^x$", tenantLookupSql: "", statementTimeoutMs: 5000, maxRows: 50, staffAgentIds: [],
  password: { saved: true }, enabled: true, academyDataSource: false, status: "draft", revision: 2,
  lastTest: { at: null, status: null, message: null }, updatedAt: "2026-11-29T00:00:00Z",
};

function fixture(actor: Request["actor"]) {
  const servers = {
    list: vi.fn().mockResolvedValue([serverView]),
    create: vi.fn().mockResolvedValue(serverView),
    update: vi.fn().mockResolvedValue(serverView),
    remove: vi.fn().mockResolvedValue({ removed: true }),
    test: vi.fn().mockResolvedValue({ ok: true, code: "host_key_needs_confirmation", message: "Signed in.", hostKeyFingerprint: FINGERPRINT, needsPin: true, failedServerId: null }),
    pinHostKey: vi.fn().mockResolvedValue(serverView),
    unpinHostKey: vi.fn().mockResolvedValue(serverView),
    generateKey: vi.fn().mockResolvedValue(serverView),
  };
  const connections = {
    servers,
    list: vi.fn().mockResolvedValue({ databases: [databaseView], academyDataSourceId: null }),
    create: vi.fn().mockResolvedValue(databaseView),
    update: vi.fn().mockResolvedValue(databaseView),
    remove: vi.fn().mockResolvedValue({ removed: true }),
    test: vi.fn().mockResolvedValue({ ok: true, code: "ok", message: "Connected.", serverVersion: "8.0", databaseCount: 3, failedServerId: null }),
    setAcademyDataSource: vi.fn().mockImplementation(async (_c: string, databaseId: string | null) => ({ academyDataSourceId: databaseId })),
    pushAll: vi.fn().mockResolvedValue(1),
  };
  const app = express();
  app.use(express.json({ verify: (req, _res, buf) => { (req as unknown as { rawBody: Buffer }).rawBody = buf; } }));
  app.use((req, _res, next) => { req.actor = actor; next(); });
  const platformApi = {
    view: vi.fn().mockResolvedValue({ configured: false, baseUrl: null }),
    save: vi.fn().mockResolvedValue({ configured: true, baseUrl: "https://platform.example.com" }),
    remove: vi.fn().mockResolvedValue({ removed: true }),
    test: vi.fn().mockResolvedValue({ ok: true, code: "ok", message: "Connected.", settingsCount: 2 }),
  };
  app.use("/api", databaseConnectionRoutes({} as Db, { connections: connections as never, platformApi: platformApi as never }));
  app.use(customerDbSidecarCallbackRoutes({ connections, configSource: () => ({ secret: "s".repeat(40) }) }));
  app.use(errorHandler);
  return { app, connections, servers, platformApi };
}

const manager: Request["actor"] = { type: "board", source: "session", userId: "manager", companyIds: [COMPANY] };
const agent = { type: "agent", agentId: "agent-a", companyId: COMPANY, source: "agent_key" } as unknown as Request["actor"];

describe("server routes", () => {
  it("save a server's key without ever returning it", async () => {
    const f = fixture(manager);
    const created = await request(f.app).post(`/api/companies/${COMPANY}/database-servers`).send({ name: "Bastion", host: "jump.example.com", username: "tunnel", privateKey: PRIVATE_KEY });
    expect(created.status).toBe(201);
    expect(created.headers["cache-control"]).toBe("no-store");
    expect(JSON.stringify(created.body)).not.toContain("PRIVATE KEY");
    expect(f.servers.create).toHaveBeenCalledWith(COMPANY, expect.objectContaining({ privateKey: PRIVATE_KEY }), "manager");
    const list = await request(f.app).get(`/api/companies/${COMPANY}/database-servers`);
    expect(list.body.servers).toHaveLength(1);
    expect(JSON.stringify(list.body)).not.toContain("PRIVATE KEY");
    const generated = await request(f.app).post(`/api/companies/${COMPANY}/database-servers/${SERVER}/generate-key`);
    expect(generated.body.privateKey).toEqual(serverView.privateKey);
    expect(f.servers.generateKey).toHaveBeenCalledWith(COMPANY, SERVER, "manager");
  });

  it("pass the jump server, test, pin and remove through to the service", async () => {
    const f = fixture(manager);
    await request(f.app).patch(`/api/companies/${COMPANY}/database-servers/${SERVER}`).send({ viaServerId: "44444444-4444-4444-8444-444444444444" });
    expect(f.servers.update).toHaveBeenCalledWith(COMPANY, SERVER, { viaServerId: "44444444-4444-4444-8444-444444444444" }, "manager");
    expect((await request(f.app).post(`/api/companies/${COMPANY}/database-servers/${SERVER}/test`)).body.hostKeyFingerprint).toBe(FINGERPRINT);
    expect((await request(f.app).post(`/api/companies/${COMPANY}/database-servers/${SERVER}/pin-host-key`).send({ fingerprint: "md5:aa" })).status).toBe(400);
    expect((await request(f.app).post(`/api/companies/${COMPANY}/database-servers/${SERVER}/pin-host-key`).send({ fingerprint: FINGERPRINT })).status).toBe(200);
    expect(f.servers.pinHostKey).toHaveBeenCalledWith(COMPANY, SERVER, FINGERPRINT, "manager");
    expect((await request(f.app).delete(`/api/companies/${COMPANY}/database-servers/${SERVER}`)).body).toEqual({ removed: true });
  });

  it("show a refused removal of a server in use as a conflict", async () => {
    const f = fixture(manager);
    const { conflict } = await import("../errors.js");
    f.servers.remove.mockRejectedValue(conflict("A database is still reached through this server; move or remove it first"));
    const res = await request(f.app).delete(`/api/companies/${COMPANY}/database-servers/${SERVER}`);
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/still reached through this server/);
  });

  it("refuse unknown fields and a server without a host", async () => {
    const f = fixture(manager);
    expect((await request(f.app).post(`/api/companies/${COMPANY}/database-servers`).send({ username: "t" })).status).toBe(400);
    expect((await request(f.app).patch(`/api/companies/${COMPANY}/database-servers/${SERVER}`).send({ sshHost: "x" })).status).toBe(400);
    expect(f.servers.create).not.toHaveBeenCalled();
  });
});

describe("database routes", () => {
  it("save passwords without ever returning them", async () => {
    const f = fixture(manager);
    const res = await request(f.app).post(`/api/companies/${COMPANY}/database-connections`).send({ name: "OSARH", serverId: SERVER, host: "10.0.0.5", user: "ro", password: PASSWORD });
    expect(res.status).toBe(201);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(JSON.stringify(res.body)).not.toContain(PASSWORD);
    expect(res.body.password).toEqual({ saved: true });
    expect(f.connections.create).toHaveBeenCalledWith(COMPANY, expect.objectContaining({ password: PASSWORD, serverId: SERVER }), "manager");
    const list = await request(f.app).get(`/api/companies/${COMPANY}/database-connections`);
    expect(list.body).toMatchObject({ academyDataSourceId: null, databases: [{ id: DATABASE }] });
    expect(JSON.stringify(list.body)).not.toContain(PASSWORD);
    const updated = await request(f.app).patch(`/api/companies/${COMPANY}/database-connections/${DATABASE}`).send({ password: PASSWORD, serverId: null });
    expect(JSON.stringify(updated.body)).not.toContain(PASSWORD);
    expect(f.connections.update).toHaveBeenCalledWith(COMPANY, DATABASE, { password: PASSWORD, serverId: null }, "manager");
  });

  it("test a database and choose the academy data source", async () => {
    const f = fixture(manager);
    expect((await request(f.app).post(`/api/companies/${COMPANY}/database-connections/${DATABASE}/test`)).body).toMatchObject({ ok: true, databaseCount: 3 });
    const set = await request(f.app).put(`/api/companies/${COMPANY}/academy-data-source`).send({ databaseId: DATABASE });
    expect(set.body).toEqual({ academyDataSourceId: DATABASE });
    const unset = await request(f.app).put(`/api/companies/${COMPANY}/academy-data-source`).send({ databaseId: null });
    expect(unset.body).toEqual({ academyDataSourceId: null });
    expect((await request(f.app).put(`/api/companies/${COMPANY}/academy-data-source`).send({ databaseId: "not-a-uuid" })).status).toBe(400);
  });

  it("serve the platform API connection under its generic path, profile included, and no longer the old one", async () => {
    const f = fixture(manager);
    expect((await request(f.app).get(`/api/companies/${COMPANY}/platform-api-connection`)).status).toBe(200);
    const profile = {
      baseUrl: "https://platform.example.com", settingsPath: "/api/accounts/{accountId}/settings", timestampHeader: "X-Time", signatureHeader: "X-Sig",
      actorSource: "chat", accountNoun: { en: "school", ar: "المدرسة" }, actions: [{ id: "newsletter", label: { en: "newsletter", ar: "النشرة" } }],
      ownerLookupSql: "SELECT id, phone, active, verified FROM owners WHERE school_id = ?",
      infoTopics: [{ id: "plan", description: "Plan", queries: [{ name: "plan", scope: "central", sql: "SELECT 1" }] }],
      testAccountId: "7",
    };
    expect((await request(f.app).put(`/api/companies/${COMPANY}/platform-api-connection`).send(profile)).status).toBe(200);
    expect(f.platformApi.save).toHaveBeenCalledWith(COMPANY, profile, "manager");
    expect((await request(f.app).put(`/api/companies/${COMPANY}/platform-api-connection`).send({ testAcademyId: "7" })).status).toBe(400);
    expect((await request(f.app).post(`/api/companies/${COMPANY}/platform-api-connection/test`)).body).toMatchObject({ ok: true });
    expect((await request(f.app).delete(`/api/companies/${COMPANY}/platform-api-connection`)).body).toEqual({ removed: true });
    expect((await request(f.app).get(`/api/companies/${COMPANY}/osarh-api-connection`)).status).toBe(404);
  });

  it("refuse unknown fields", async () => {
    const f = fixture(manager);
    expect((await request(f.app).post(`/api/companies/${COMPANY}/database-connections`).send({ host: "db", user: "ro", mysqlPassword: "x" })).status).toBe(400);
    expect((await request(f.app).patch(`/api/companies/${COMPANY}/database-connections/${DATABASE}`).send({ ssh: { host: "x" } })).status).toBe(400);
    expect(f.connections.create).not.toHaveBeenCalled();
  });
});

describe("access", () => {
  it("is people only", async () => {
    const f = fixture(agent);
    expect((await request(f.app).get(`/api/companies/${COMPANY}/database-servers`)).status).toBe(403);
    expect((await request(f.app).post(`/api/companies/${COMPANY}/database-servers`).send({ host: "h", username: "u" })).status).toBe(403);
    expect((await request(f.app).get(`/api/companies/${COMPANY}/database-connections`)).status).toBe(403);
    expect((await request(f.app).post(`/api/companies/${COMPANY}/database-connections/${DATABASE}/test`)).status).toBe(403);
    expect((await request(f.app).put(`/api/companies/${COMPANY}/academy-data-source`).send({ databaseId: null })).status).toBe(403);
    expect(f.servers.create).not.toHaveBeenCalled();
    expect(f.connections.setAcademyDataSource).not.toHaveBeenCalled();
  });

  it("accepts the sidecar's config request only when signed", async () => {
    const f = fixture({ type: "none" } as unknown as Request["actor"]);
    const body = JSON.stringify({ reason: "startup" });
    const unsigned = await request(f.app).post("/api/osarh-db-sidecar/config-request").set("content-type", "application/json").send(body);
    expect(unsigned.status).toBe(401);
    const tampered = await request(f.app).post("/api/osarh-db-sidecar/config-request").set("content-type", "application/json")
      .set(customerDbSignedHeaders({ secret: "s".repeat(40), method: "POST", path: "/api/osarh-db-sidecar/config-request", body: JSON.stringify({ reason: "other" }) })).send(body);
    expect(tampered.status).toBe(401);
    expect(f.connections.pushAll).not.toHaveBeenCalled();
    const signed = await request(f.app).post("/api/osarh-db-sidecar/config-request").set("content-type", "application/json")
      .set(customerDbSignedHeaders({ secret: "s".repeat(40), method: "POST", path: "/api/osarh-db-sidecar/config-request", body })).send(body);
    expect(signed.status).toBe(202);
    expect(f.connections.pushAll).toHaveBeenCalledWith("sidecar_request");
  });
});
