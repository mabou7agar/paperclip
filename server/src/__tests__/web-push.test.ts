import { createHash, createECDH, randomBytes, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { Agent } from "node:https";
import { connect } from "node:net";
import express from "express";
import request from "supertest";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agents,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  issues,
  webPushDeliveries,
  webPushSubscriptions,
} from "@paperclipai/db";
import { isAllowedWebPushEndpoint } from "@paperclipai/shared";
import { errorHandler } from "../middleware/error-handler.js";
import { secretSensitiveRouteFamily } from "../middleware/http-log-policy.js";
import { webPushRoutes } from "../routes/web-push.js";
import { approvalService } from "../services/approvals.js";
import { attentionService } from "../services/attention.js";
import { createDeliveryWorkCoordinator } from "../services/delivery-work-coordinator.js";
import { issueThreadInteractionService } from "../services/issue-thread-interactions.js";
import { readWebPushConfig } from "../services/web-push/config.js";
import {
  registerWebPushDeliveryWork,
  WEB_PUSH_CLAIM_MS,
  WEB_PUSH_MAX_ATTEMPTS,
  webPushDeliveryService,
} from "../services/web-push/delivery.js";
import { enqueueInteractionWebPush } from "../services/web-push/enqueue.js";
import {
  createWebPushTransport,
  webPushOutcomeForStatus,
  type WebPushMessage,
  type WebPushOutcome,
  type WebPushTarget,
} from "../services/web-push/transport.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

function keyPair() {
  const curve = createECDH("prime256v1");
  curve.generateKeys();
  return { publicKey: curve.getPublicKey().toString("base64url"), privateKey: curve.getPrivateKey().toString("base64url").padStart(43, "A") };
}

const vapid = keyPair();
const settings = {
  PAPERCLIP_WEB_PUSH_PUBLIC_KEY: vapid.publicKey,
  PAPERCLIP_WEB_PUSH_PRIVATE_KEY: vapid.privateKey,
  PAPERCLIP_WEB_PUSH_SUBJECT: "mailto:owner@paperclip.example",
};
const deviceKeys = () => ({ p256dh: keyPair().publicKey, auth: randomBytes(16).toString("base64url") });
const newEndpoint = () => `https://fcm.googleapis.com/fcm/send/${randomUUID()}`;

describe("web push endpoint allowlist", () => {
  it.each([
    "https://fcm.googleapis.com/fcm/send/abc:def",
    "https://web.push.apple.com/QGk",
    "https://updates.push.services.mozilla.com/wpush/v2/abc",
    "https://wns2-par02p.notify.windows.com/w/?token=abc",
  ])("accepts %s", (endpoint) => expect(isAllowedWebPushEndpoint(endpoint)).toBe(true));

  it.each([
    "http://fcm.googleapis.com/fcm/send/abc",
    "https://fcm.googleapis.com:8443/fcm/send/abc",
    "https://user:pass@fcm.googleapis.com/fcm/send/abc",
    "https://fcm.googleapis.com.evil.example/x",
    "https://evil.example/?fcm.googleapis.com",
    "https://evilnotify.windows.com/x",
    "https://notify.windows.com/x",
    "https://.notify.windows.com/x",
    "https://127.0.0.1/x",
    "https://169.254.169.254/latest/meta-data",
    "https://localhost/x",
    "https://[::1]/x",
    "file:///etc/passwd",
    "not a url",
    `https://fcm.googleapis.com/${"a".repeat(2100)}`,
  ])("rejects %s", (endpoint) => expect(isAllowedWebPushEndpoint(endpoint)).toBe(false));
});

describe("web push settings", () => {
  it("is off unless every setting is present and usable", () => {
    expect(readWebPushConfig(settings)).toEqual({
      publicKey: vapid.publicKey, privateKey: vapid.privateKey, subject: "mailto:owner@paperclip.example",
    });
    expect(readWebPushConfig({})).toBeNull();
    for (const name of Object.keys(settings)) {
      expect(readWebPushConfig({ ...settings, [name]: undefined }), name).toBeNull();
      expect(readWebPushConfig({ ...settings, [name]: "nonsense" }), name).toBeNull();
    }
  });

  it("keeps request bodies with device keys out of failure logs", () => {
    for (const path of ["/api/companies/c/web-push/devices", "/api/web-push/renew", "/api/web-push"]) {
      expect(secretSensitiveRouteFamily("POST", path)).toBe("web_push");
    }
  });
});

describe("web push transport", () => {
  let server: Server;
  let answer: { status: number; headers?: Record<string, string> } | "hang";
  let received: Array<{ url: string; headers: Record<string, unknown>; body: Buffer }>;
  // The real library and https client, with the socket pointed at a local server.
  class LocalAgent extends Agent {
    override createConnection() {
      return connect((server.address() as { port: number }).port, "127.0.0.1");
    }
  }
  const target = (): WebPushTarget => {
    const keys = deviceKeys();
    return { endpoint: newEndpoint(), p256dhKey: keys.p256dh, authKey: keys.auth };
  };
  const config = readWebPushConfig(settings)!;
  const message: WebPushMessage = { payload: JSON.stringify({ title: "very private title" }), topic: "topic-1", ttlSeconds: 60 };

  beforeAll(async () => {
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        received.push({ url: req.url ?? "", headers: req.headers, body: Buffer.concat(chunks) });
        if (answer === "hang") return;
        res.writeHead(answer.status, answer.headers).end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  });
  beforeEach(() => { received = []; answer = { status: 201 }; });
  afterAll(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  it("sends an encrypted, signed message", async () => {
    const send = createWebPushTransport({ agent: () => new LocalAgent() });
    await expect(send(config, target(), message)).resolves.toEqual({ kind: "sent" });
    expect(received).toHaveLength(1);
    expect(received[0]!.headers).toMatchObject({ ttl: "60", urgency: "high", topic: "topic-1", "content-encoding": "aes128gcm" });
    expect(String(received[0]!.headers.authorization)).toMatch(/^vapid t=/);
    expect(received[0]!.body.includes("very private title")).toBe(false);
  });

  it("does not follow a redirect", async () => {
    answer = { status: 307, headers: { location: "https://169.254.169.254/" } };
    const send = createWebPushTransport({ agent: () => new LocalAgent() });
    await expect(send(config, target(), message)).resolves.toEqual({ kind: "rejected", code: "http_307" });
    expect(received).toHaveLength(1);
  });

  it("gives up at the deadline and never contacts an address that is not allowed", async () => {
    answer = "hang";
    const send = createWebPushTransport({ agent: () => new LocalAgent(), timeoutMs: 100 });
    await expect(send(config, target(), message)).resolves.toMatchObject({ kind: "retry", code: "unreachable" });
    received = [];
    await expect(send(config, { ...target(), endpoint: "https://127.0.0.1/x" }, message))
      .resolves.toEqual({ kind: "rejected", code: "endpoint_not_allowed" });
    expect(received).toHaveLength(0);
  });

  it("maps push service answers", () => {
    expect(webPushOutcomeForStatus(404, undefined)).toEqual({ kind: "gone" });
    expect(webPushOutcomeForStatus(410, undefined)).toEqual({ kind: "gone" });
    expect(webPushOutcomeForStatus(429, "120")).toEqual({ kind: "retry", code: "http_429", retryAfterMs: 120_000 });
    expect(webPushOutcomeForStatus(503, undefined)).toMatchObject({ kind: "retry" });
    expect(webPushOutcomeForStatus(403, undefined)).toMatchObject({ kind: "rejected" });
  });
});

const support = await getEmbeddedPostgresTestSupport();
describe.skipIf(!support.supported)("web push for waiting cards", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let clock: Date;
  let sent: Array<{ endpoint: string; payload: Record<string, any>; topic?: string }>;
  let outcomes: WebPushOutcome[];
  const previous = Object.fromEntries(Object.keys(settings).map((name) => [name, process.env[name]]));

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-web-push-");
    db = createDb(database.connectionString);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
  beforeEach(async () => {
    Object.assign(process.env, settings);
    await db.execute(sql`truncate companies, web_push_subscriptions cascade`);
    // Ahead of the real clock that stamps new rows, however slow the machine is.
    clock = new Date(Date.now() + 10 * 60_000);
    sent = [];
    outcomes = [];
  });
  afterEach(() => { vi.restoreAllMocks(); });
  afterAll(async () => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await db?.$client.end({ timeout: 1 });
    await database?.cleanup();
  });

  const send = async (_config: unknown, target: WebPushTarget, message: WebPushMessage): Promise<WebPushOutcome> => {
    sent.push({ endpoint: target.endpoint, payload: JSON.parse(message.payload), topic: message.topic });
    return outcomes.shift() ?? { kind: "sent" };
  };
  const worker = () => webPushDeliveryService(db, { send, now: () => clock, waitingCount: async () => 3 });
  const advance = (ms: number) => { clock = new Date(clock.getTime() + ms); };

  async function seed(issue: Partial<typeof issues.$inferInsert> = {}) {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const prefix = `W${companyId.replaceAll("-", "").slice(0, 6).toUpperCase()}`;
    await db.insert(companies).values({ id: companyId, name: "Push", issuePrefix: prefix });
    await db.insert(agents).values({
      id: agentId, companyId, name: "Worker", role: "operator", status: "idle",
      adapterType: "paperclip_runner", adapterConfig: {}, runtimeConfig: {}, permissions: {},
    });
    await db.insert(issues).values({
      id: issueId, companyId, title: "Ordinary task", identifier: `${prefix}-1`, status: "in_progress", priority: "medium",
      assigneeAgentId: agentId, ...issue,
    });
    const member = async (userId: string, role: string, status = "active") => {
      await db.insert(authUsers).values({
        id: userId, name: userId, email: `${userId}@example.test`, createdAt: new Date(), updatedAt: new Date(),
      }).onConflictDoNothing();
      await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: userId, status, membershipRole: role });
    };
    const create = (input: Record<string, unknown>, actor: Record<string, unknown> = { agentId }) =>
      issueThreadInteractionService(db).create({ id: issueId, companyId }, { ...question(), ...input } as never, actor as never);
    return { companyId, agentId, issueId, prefix, member, create };
  }

  async function device(userId: string) {
    const keys = deviceKeys();
    const endpoint = newEndpoint();
    const [row] = await db.insert(webPushSubscriptions).values({
      userId, endpoint, p256dhKey: keys.p256dh, authKey: keys.auth, deviceLabel: "Phone",
    }).returning();
    return row!;
  }

  const question = (prompt = "Which **environment**?") => ({
    kind: "ask_user_questions" as const,
    payload: {
      version: 1 as const,
      questions: [{
        id: "env", prompt, selectionMode: "single" as const,
        options: [{ id: "staging", label: "Staging" }, { id: "prod", label: "Production" }],
      }],
    },
  });

  describe("recipients", () => {
    it("sends an addressed card only to that person, on all their devices", async () => {
      const fixture = await seed();
      await fixture.member("owner", "owner");
      await fixture.member("operator", "operator");
      await device("owner");
      const phones = [await device("operator"), await device("operator")];
      await fixture.create({ addresseeUserId: "operator" });
      await worker().processDue();
      expect(sent.map((item) => item.endpoint).sort()).toEqual(phones.map((phone) => phone.endpoint).sort());
    });

    it("sends a board card to the owner before other members", async () => {
      const fixture = await seed();
      await fixture.member("operator", "operator");
      await fixture.member("owner", "owner");
      await device("operator");
      const phone = await device("owner");
      const card = await fixture.create({});
      await worker().processDue();
      expect(sent.map((item) => item.endpoint)).toEqual([phone.endpoint]);
      expect(sent[0]!.payload).toEqual({
        version: 1,
        title: `Question for you · ${fixture.prefix}-1`,
        body: "Which environment?",
        url: `/${fixture.prefix}/for-you?card=issue_thread_interaction%3A${card.id}&task=${fixture.prefix}-1`,
        tag: `card:issue_thread_interaction:${card.id}`,
        badge: 3,
      });
    });

    it.each([
      ["a viewer", "viewer", "active"],
      ["a removed member", "owner", "archived"],
    ])("never sends to %s", async (_name, role, status) => {
      const fixture = await seed();
      await fixture.member("person", role, status);
      await device("person");
      await fixture.create({});
      await worker().processDue();
      expect(sent).toEqual([]);
      expect(await db.select().from(webPushDeliveries)).toEqual([]);
    });

    it("never sends to someone outside the company", async () => {
      const fixture = await seed();
      await device("stranger");
      await fixture.create({});
      await worker().processDue();
      expect(sent).toEqual([]);
    });

    it("passes over a person who cannot read the task", async () => {
      const fixture = await seed({ visibility: "private", createdByUserId: "operator", responsibleUserId: "operator" } as never);
      await fixture.member("owner", "owner");
      await fixture.member("operator", "operator");
      await device("owner");
      const phone = await device("operator");
      await fixture.create({});
      await worker().processDue();
      expect(sent.map((item) => item.endpoint)).toEqual([phone.endpoint]);
    });

    it("never sends a card to its creator or for an agent", async () => {
      const fixture = await seed();
      await fixture.member("owner", "owner");
      await device("owner");
      await fixture.create({}, { userId: "owner" });
      const otherAgentId = randomUUID();
      await db.insert(agents).values({
        id: otherAgentId, companyId: fixture.companyId, name: "Reviewer", role: "operator", status: "idle",
        adapterType: "paperclip_runner", adapterConfig: {}, runtimeConfig: {}, permissions: {},
      });
      await fixture.create({ addresseeAgentId: otherAgentId });
      await worker().processDue();
      expect(sent).toEqual([]);
    });

    it("checks membership and the card again just before sending", async () => {
      const fixture = await seed();
      await fixture.member("owner", "owner");
      await device("owner");
      const answered = await fixture.create({});
      await db.execute(sql`update issue_thread_interactions set status = 'answered' where id = ${answered.id}`);
      await worker().processDue();
      const second = await fixture.create({});
      await db.update(companyMemberships).set({ status: "archived" }).where(eq(companyMemberships.companyId, fixture.companyId));
      await worker().processDue();
      expect(sent).toEqual([]);
      const rows = await db.select().from(webPushDeliveries);
      expect(Object.fromEntries(rows.map((row) => [row.sourceId, row.lastErrorCode]))).toEqual({
        [answered.id]: "no_longer_waiting", [second.id]: "not_a_recipient",
      });
    });

    it("tells the new person when a card is transferred", async () => {
      const fixture = await seed();
      await fixture.member("owner", "owner");
      await fixture.member("operator", "operator");
      await device("owner");
      const phone = await device("operator");
      const card = await fixture.create({ addresseeUserId: "owner" });
      await worker().processDue();
      sent = [];
      await attentionService(db).transfer(fixture.companyId, {
        sourceKind: "issue_thread_interaction", sourceId: card.id, toUserId: "operator",
        actor: { type: "board", userId: "owner", source: "session", companyIds: [fixture.companyId] },
      });
      advance(1_000);
      await worker().processDue();
      expect(sent.map((item) => item.endpoint)).toEqual([phone.endpoint]);
    });

    it("sends an approval to the owner, after its task link had time to be saved", async () => {
      const fixture = await seed();
      await fixture.member("owner", "owner");
      await device("owner");
      await approvalService(db).create(fixture.companyId, {
        type: "request_board_approval", requestedByAgentId: fixture.agentId, payload: { title: "Publish the new prices" },
      });
      const [row] = await db.select().from(webPushDeliveries);
      expect(row!.nextAttemptAt.getTime() - row!.createdAt.getTime()).toBeGreaterThan(4_000);
      await worker().processDue();
      expect(sent.map((item) => [item.payload.title, item.payload.body])).toEqual([["Approval for you", "Publish the new prices"]]);
    });
  });

  it("says nothing about a card on secrets or access", async () => {
    const fixture = await seed();
    await fixture.member("owner", "owner");
    await device("owner");
    await fixture.create(question("Should the worker use the production API key sk-123?"));
    await worker().processDue();
    expect(sent[0]!.payload).toMatchObject({ title: "A decision needs you", body: `${fixture.prefix}-1` });
    expect(JSON.stringify(sent[0]!.payload)).not.toContain("sk-123");
  });

  it("sends once per card and device, however often the card is requested or the worker runs", async () => {
    const fixture = await seed();
    await fixture.member("owner", "owner");
    await device("owner");
    const card = await fixture.create({ idempotencyKey: "same" });
    await fixture.create({ idempotencyKey: "same" });
    await enqueueInteractionWebPush(db, card);
    await Promise.all([worker().processDue(), worker().processDue(), worker().processDue()]);
    advance(WEB_PUSH_CLAIM_MS * 10);
    await worker().processDue();
    expect(sent).toHaveLength(1);
    expect(await worker().nextDueAt()).toBeNull();
  });

  it("does not notify when the card's own transaction rolls back", async () => {
    const fixture = await seed();
    await fixture.member("owner", "owner");
    await device("owner");
    const card = await fixture.create({ addresseeUserId: "owner" });
    await db.delete(webPushDeliveries);
    await expect(db.transaction(async (tx) => {
      await enqueueInteractionWebPush(tx, card);
      throw new Error("rolled back");
    })).rejects.toThrow("rolled back");
    await worker().processDue();
    expect(sent).toEqual([]);
  });

  it("retries a busy push service with growing waits, then stops", async () => {
    const fixture = await seed();
    await fixture.member("owner", "owner");
    const phone = await device("owner");
    await fixture.create({});
    outcomes = Array.from({ length: 10 }, () => ({ kind: "retry", code: "http_503", retryAfterMs: null }) as const);
    await worker().processDue();
    await worker().processDue();
    expect(sent).toHaveLength(1);
    for (let attempt = 1; attempt < WEB_PUSH_MAX_ATTEMPTS + 3; attempt += 1) {
      const next = await worker().nextDueAt();
      if (next === null) break;
      expect(next).toBeGreaterThan(clock.getTime());
      clock = new Date(next);
      await worker().processDue();
    }
    expect(sent).toHaveLength(WEB_PUSH_MAX_ATTEMPTS);
    expect(await db.select().from(webPushDeliveries)).toMatchObject([{ status: "failed", lastErrorCode: "http_503" }]);
    expect((await db.select().from(webPushSubscriptions).where(eq(webPushSubscriptions.id, phone.id)))[0]!.lastFailureAt).not.toBeNull();
  });

  it("finishes a send that a stopped server left open", async () => {
    const fixture = await seed();
    await fixture.member("owner", "owner");
    await device("owner");
    await fixture.create({});
    await db.update(webPushDeliveries).set({
      status: "sending", attempts: 1, nextAttemptAt: new Date(clock.getTime() + WEB_PUSH_CLAIM_MS),
    });
    await worker().processDue();
    expect(sent).toHaveLength(0);
    advance(WEB_PUSH_CLAIM_MS + 1);
    await worker().processDue();
    expect(sent).toHaveLength(1);
  });

  it("forgets a device the push service no longer knows", async () => {
    const fixture = await seed();
    await fixture.member("owner", "owner");
    await device("owner");
    const kept = await device("someone-else");
    await fixture.create({});
    outcomes = [{ kind: "gone" }];
    await worker().processDue();
    expect((await db.select().from(webPushSubscriptions)).map((row) => row.id)).toEqual([kept.id]);
    expect(await db.select().from(webPushDeliveries)).toEqual([]);
  });

  it("names answered cards so the next notice closes them", async () => {
    const fixture = await seed();
    await fixture.member("owner", "owner");
    await device("owner");
    const first = await fixture.create({ addresseeUserId: "owner" });
    await worker().processDue();
    await db.execute(sql`update issue_thread_interactions set status = 'answered' where id = ${first.id}`);
    await fixture.create({});
    await worker().processDue();
    expect(sent[1]!.payload.close).toEqual([`card:issue_thread_interaction:${first.id}`]);
  });

  it("records and sends nothing without keys", async () => {
    for (const name of Object.keys(settings)) delete process.env[name];
    const fixture = await seed();
    await fixture.member("owner", "owner");
    await device("owner");
    await fixture.create({});
    expect(await db.select().from(webPushDeliveries)).toEqual([]);
    await worker().processDue();
    expect(sent).toEqual([]);
    expect(await worker().nextDueAt()).toBeNull();
  });

  it("wakes on a committed card and is quiet before and after", async () => {
    const fixture = await seed();
    await fixture.member("owner", "owner");
    await device("owner");
    const service = webPushDeliveryService(db, { send, waitingCount: async () => 1 });
    const processDue = vi.fn(service.processDue);
    const coordinator = createDeliveryWorkCoordinator({ owner: db, canRun: () => true, onError: (error) => { throw error; } });
    try {
      await registerWebPushDeliveryWork(coordinator, { ...service, processDue }, () => true).ready;
      expect(processDue).toHaveBeenCalled();
      // A late database notice of an earlier test may add a run; it must settle too.
      await vi.waitFor(() => expect(coordinator.nextWakeAt()).toBeNull());
      await fixture.create({});
      await vi.waitFor(() => expect(sent).toHaveLength(1));
      await vi.waitFor(() => expect(coordinator.nextWakeAt()).toBeNull());
    } finally {
      await coordinator.stop();
    }
  });

  describe("routes", () => {
    const app = (companyId: string, actor: Record<string, unknown> = {}) => {
      const server = express();
      server.use(express.json());
      server.use((req, _res, next) => {
        req.actor = {
          type: "board", source: "session", userId: "alice", companyIds: [companyId],
          memberships: [{ companyId, membershipRole: "viewer", status: "active" }], ...actor,
        } as never;
        next();
      });
      server.use("/api", webPushRoutes(db, { send }));
      server.use(errorHandler);
      return server;
    };
    const body = (subscription = { endpoint: newEndpoint(), keys: deviceKeys() }) => ({ subscription, deviceLabel: "iPhone" });

    it("lets a person add, list, test and remove their own device without exposing its address", async () => {
      const { companyId } = await seed();
      const server = app(companyId);
      const input = body();
      const created = await request(server).post(`/api/companies/${companyId}/web-push/devices`).send(input).expect(201);
      await request(server).post(`/api/companies/${companyId}/web-push/devices`).send(input).expect(201);
      const status = await request(server).get("/api/web-push").expect(200);
      expect(status.body).toMatchObject({ enabled: true, publicKey: vapid.publicKey, devices: [{ id: created.body.id, deviceLabel: "iPhone" }] });
      expect(status.body.devices[0].fingerprint).toBe(createHash("sha256").update(input.subscription.endpoint).digest("hex"));
      expect(status.headers["cache-control"]).toBe("private, no-store");
      for (const secret of [input.subscription.endpoint, input.subscription.keys.auth, input.subscription.keys.p256dh, vapid.privateKey]) {
        expect(JSON.stringify([status.body, created.body])).not.toContain(secret);
      }
      const url = `/api/companies/${companyId}/web-push/devices/${created.body.id}`;
      await request(server).post(`${url}/test`).expect(200, { delivered: true });
      await request(server).post(`${url}/test`).expect(429);
      expect(sent.map((item) => item.endpoint)).toEqual([input.subscription.endpoint]);
      await request(server).delete(url).expect(204);
      expect((await request(server).get("/api/web-push")).body.devices).toEqual([]);
      const entries = await db.select().from(activityLog).where(and(eq(activityLog.companyId, companyId), eq(activityLog.entityType, "web_push_device")));
      expect(entries.map((entry) => entry.action).sort()).toEqual([
        "web_push_device.added", "web_push_device.added", "web_push_device.removed", "web_push_device.tested",
      ]);
      expect(JSON.stringify(entries)).not.toContain(input.subscription.endpoint);
    });

    it("keeps one person's device out of another person's reach", async () => {
      const { companyId } = await seed();
      const phone = await device("bob");
      const server = app(companyId);
      const url = `/api/companies/${companyId}/web-push/devices/${phone.id}`;
      expect((await request(server).get("/api/web-push")).body.devices).toEqual([]);
      await request(server).delete(url).expect(404);
      await request(server).post(`${url}/test`).expect(404);
      await request(server).post("/api/web-push/renew").send({
        previousEndpoint: phone.endpoint, subscription: { endpoint: newEndpoint(), keys: deviceKeys() },
      }).expect(404);
      await request(server).post(`/api/companies/${companyId}/web-push/devices`)
        .send(body({ endpoint: phone.endpoint, keys: deviceKeys() })).expect(409);
      expect(sent).toEqual([]);
      expect(await db.select().from(webPushSubscriptions)).toMatchObject([{ id: phone.id, userId: "bob", endpoint: phone.endpoint, authKey: phone.authKey }]);
    });

    it("moves a shared phone to the person who signs in on it", async () => {
      const { companyId } = await seed();
      const phone = await device("bob");
      await request(app(companyId)).post(`/api/companies/${companyId}/web-push/devices`)
        .send(body({ endpoint: phone.endpoint, keys: { p256dh: phone.p256dhKey, auth: phone.authKey } })).expect(201);
      expect(await db.select().from(webPushSubscriptions)).toMatchObject([{ userId: "alice", endpoint: phone.endpoint }]);
    });

    it("moves a device to its renewed address", async () => {
      const fixture = await seed();
      await fixture.member("alice", "operator");
      const phone = await device("alice");
      const endpoint = newEndpoint();
      await request(app(fixture.companyId)).post("/api/web-push/renew")
        .send({ previousEndpoint: phone.endpoint, subscription: { endpoint, keys: deviceKeys() } }).expect(200);
      expect(await db.select().from(webPushSubscriptions)).toMatchObject([{ id: phone.id, endpoint }]);
    });

    it("rejects other callers, other companies and unsupported addresses", async () => {
      const { companyId } = await seed();
      for (const actor of [
        { type: "none", source: "none" },
        { type: "agent", source: "agent_key", companyId, agentId: "agent" },
        { userId: undefined },
        { source: "board_key" },
      ]) {
        await request(app(companyId, actor)).get("/api/web-push").expect(403);
        await request(app(companyId, actor)).post(`/api/companies/${companyId}/web-push/devices`).send(body()).expect(403);
      }
      await request(app(companyId, { companyIds: [] })).post(`/api/companies/${companyId}/web-push/devices`).send(body()).expect(403);
      await request(app(companyId)).post(`/api/companies/${companyId}/web-push/devices`)
        .send(body({ endpoint: "https://127.0.0.1/x", keys: deviceKeys() })).expect(400);
      expect(await db.select().from(webPushSubscriptions)).toEqual([]);
    });

    it("says notifications are off without keys and accepts no device", async () => {
      const { companyId } = await seed();
      for (const name of Object.keys(settings)) delete process.env[name];
      expect((await request(app(companyId)).get("/api/web-push").expect(200)).body).toEqual({ enabled: false, publicKey: null, devices: [] });
      await request(app(companyId)).post(`/api/companies/${companyId}/web-push/devices`).send(body()).expect(422);
    });
  });
});
