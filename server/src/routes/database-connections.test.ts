import express, { type Request } from "express";
import type { Db } from "@paperclipai/db";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { errorHandler } from "../middleware/index.js";
import { osarhDbSignedHeaders } from "../services/osarh-db/signature.js";

vi.mock("./connection-management-authz.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./connection-management-authz.js")>()),
  connectionManagementGuard: () => () => (_req: unknown, _res: unknown, next: () => void) => next(),
  connectionRequestUserId: (req: { actor?: { userId?: string } }) => req.actor?.userId ?? null,
}));

const { databaseConnectionRoutes, osarhDbSidecarCallbackRoutes } = await import("./database-connections.js");

const COMPANY = "11111111-1111-4111-8111-111111111111";
const PASSWORD = "mysql-password-never-returned";
const PRIVATE_KEY = "-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\n-----END OPENSSH PRIVATE KEY-----";
const view = {
  id: "c-1", companyId: COMPANY, provider: "osarh_mysql", name: "OSARH", ssh: { host: "jump", port: 22, username: "t" }, mysql: { host: "db", port: 3306, user: "ro" },
  centralDatabase: "osarh_platform", tenantDatabasePattern: "^x$", statementTimeoutMs: 5000, maxRows: 50, staffAgentIds: [],
  sshPrivateKey: { saved: true, publicKey: "ssh-ed25519 AAAA paperclip-database-tunnel", fingerprint: null }, mysqlPassword: { saved: true },
  hostKey: { pinnedFingerprint: null, pinnedAt: null, observedFingerprint: null, needsConfirmation: false }, status: "draft", revision: 2,
  lastTest: { at: null, status: null, message: null }, updatedAt: "2026-11-29T00:00:00Z",
};

function fixture(actor: Request["actor"]) {
  const connections = {
    get: vi.fn().mockResolvedValue(view),
    save: vi.fn().mockResolvedValue(view),
    test: vi.fn().mockResolvedValue({ ok: true, code: "host_key_needs_confirmation", message: "Connected.", hostKeyFingerprint: `SHA256:${"A".repeat(43)}`, needsPin: true, serverVersion: "8.0" }),
    pinHostKey: vi.fn().mockResolvedValue(view),
    unpinHostKey: vi.fn().mockResolvedValue(view),
    remove: vi.fn().mockResolvedValue({ removed: true }),
    pushAll: vi.fn().mockResolvedValue(1),
  };
  const app = express();
  app.use(express.json({ verify: (req, _res, buf) => { (req as unknown as { rawBody: Buffer }).rawBody = buf; } }));
  app.use((req, _res, next) => { req.actor = actor; next(); });
  app.use("/api", databaseConnectionRoutes({} as Db, { connections: connections as never }));
  app.use(osarhDbSidecarCallbackRoutes({ connections, configSource: () => ({ secret: "s".repeat(40) }) }));
  app.use(errorHandler);
  return { app, connections };
}

const manager: Request["actor"] = { type: "board", source: "session", userId: "manager", companyIds: [COMPANY] };
const agent = { type: "agent", agentId: "agent-a", companyId: COMPANY, source: "agent_key" } as unknown as Request["actor"];

describe("database connection routes", () => {
  it("saves secrets without ever returning them", async () => {
    const f = fixture(manager);
    const res = await request(f.app).put(`/api/companies/${COMPANY}/database-connections/osarh`).send({
      ssh: { host: "jump.example.com", username: "tunnel" }, mysql: { host: "10.0.0.5", user: "ro" }, mysqlPassword: PASSWORD, sshPrivateKey: PRIVATE_KEY,
    });
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(JSON.stringify(res.body)).not.toContain(PASSWORD);
    expect(JSON.stringify(res.body)).not.toContain("PRIVATE KEY");
    expect(res.body.mysqlPassword).toEqual({ saved: true });
    expect(f.connections.save).toHaveBeenCalledWith(COMPANY, expect.objectContaining({ mysqlPassword: PASSWORD }), "manager");
    const list = await request(f.app).get(`/api/companies/${COMPANY}/database-connections`);
    expect(JSON.stringify(list.body)).not.toContain(PASSWORD);
  });

  it("is people only", async () => {
    const f = fixture(agent);
    expect((await request(f.app).get(`/api/companies/${COMPANY}/database-connections`)).status).toBe(403);
    expect((await request(f.app).put(`/api/companies/${COMPANY}/database-connections/osarh`).send({ mysqlPassword: "x" })).status).toBe(403);
    expect((await request(f.app).post(`/api/companies/${COMPANY}/database-connections/osarh/test`)).status).toBe(403);
    expect(f.connections.save).not.toHaveBeenCalled();
  });

  it("refuses unknown fields and a malformed host key pin", async () => {
    const f = fixture(manager);
    expect((await request(f.app).put(`/api/companies/${COMPANY}/database-connections/osarh`).send({ password: "x" })).status).toBe(400);
    expect((await request(f.app).post(`/api/companies/${COMPANY}/database-connections/osarh/pin-host-key`).send({ fingerprint: "md5:aa" })).status).toBe(400);
    const pinned = await request(f.app).post(`/api/companies/${COMPANY}/database-connections/osarh/pin-host-key`).send({ fingerprint: `SHA256:${"A".repeat(43)}` });
    expect(pinned.status).toBe(200);
    expect(f.connections.pinHostKey).toHaveBeenCalledWith(COMPANY, `SHA256:${"A".repeat(43)}`, "manager");
  });

  it("accepts the sidecar's config request only when signed", async () => {
    const f = fixture({ type: "none" } as unknown as Request["actor"]);
    const body = JSON.stringify({ reason: "startup" });
    const unsigned = await request(f.app).post("/api/osarh-db-sidecar/config-request").set("content-type", "application/json").send(body);
    expect(unsigned.status).toBe(401);
    const tampered = await request(f.app).post("/api/osarh-db-sidecar/config-request").set("content-type", "application/json")
      .set(osarhDbSignedHeaders({ secret: "s".repeat(40), method: "POST", path: "/api/osarh-db-sidecar/config-request", body: JSON.stringify({ reason: "other" }) })).send(body);
    expect(tampered.status).toBe(401);
    expect(f.connections.pushAll).not.toHaveBeenCalled();
    const signed = await request(f.app).post("/api/osarh-db-sidecar/config-request").set("content-type", "application/json")
      .set(osarhDbSignedHeaders({ secret: "s".repeat(40), method: "POST", path: "/api/osarh-db-sidecar/config-request", body })).send(body);
    expect(signed.status).toBe(202);
    expect(f.connections.pushAll).toHaveBeenCalledWith("sidecar_request");
  });
});
