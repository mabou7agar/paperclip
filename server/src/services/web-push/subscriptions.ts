import { createHash } from "node:crypto";
import { and, asc, count, eq } from "drizzle-orm";
import { companyMemberships, webPushSubscriptions, type Db } from "@paperclipai/db";
import {
  WEB_PUSH_MAX_DEVICES_PER_USER,
  type CreateWebPushDevice,
  type RenewWebPushDevice,
  type WebPushDevice,
  type WebPushStatus,
  type WebPushTestResult,
} from "@paperclipai/shared";
import { conflict, notFound, tooManyRequests, unprocessable } from "../../errors.js";
import { logger } from "../../middleware/logger.js";
import { persistActivity, publishActivity } from "../activity-log.js";
import { readWebPushConfig, type WebPushConfig } from "./config.js";
import { createWebPushTransport, type WebPushSend } from "./transport.js";

type SubscriptionRow = typeof webPushSubscriptions.$inferSelect;
type DeviceAction = "web_push_device.added" | "web_push_device.renewed" | "web_push_device.removed" | "web_push_device.tested";

const TEST_INTERVAL_MS = 10_000;

function toDevice(row: SubscriptionRow): WebPushDevice {
  return {
    id: row.id,
    deviceLabel: row.deviceLabel,
    fingerprint: createHash("sha256").update(row.endpoint).digest("hex"),
    createdAt: row.createdAt.toISOString(),
    lastSuccessAt: row.lastSuccessAt?.toISOString() ?? null,
    lastFailureAt: row.lastFailureAt?.toISOString() ?? null,
  };
}

/** A person's own devices. Every read and write is filtered by that person. */
export function webPushSubscriptionService(
  db: Db,
  options: { send?: WebPushSend; config?: () => WebPushConfig | null; now?: () => number } = {},
) {
  const config = options.config ?? (() => readWebPushConfig());
  const send = options.send ?? createWebPushTransport();
  const now = options.now ?? Date.now;
  const lastTestAt = new Map<string, number>();

  function requireConfig() {
    const keys = config();
    if (!keys) throw unprocessable("Notifications are not set up on this server");
    return keys;
  }

  /** The company is audit context only; the entry names the device row, never its address. */
  async function withAudit<T extends { id: string }>(
    companyId: string,
    userId: string,
    action: DeviceAction,
    write: (tx: Db) => Promise<T>,
  ): Promise<T> {
    const { result, publication } = await db.transaction(async (transaction) => {
      const tx = transaction as unknown as Db;
      const written = await write(tx);
      const activity = await persistActivity(tx, {
        companyId, actorType: "user", actorId: userId, action, entityType: "web_push_device", entityId: written.id,
      });
      return { result: written, publication: activity.publication };
    });
    try { publishActivity(publication); }
    catch { logger.warn("Could not publish committed notification device activity"); }
    return result;
  }

  async function status(userId: string): Promise<WebPushStatus> {
    const keys = config();
    const rows = await db.select().from(webPushSubscriptions)
      .where(eq(webPushSubscriptions.userId, userId))
      .orderBy(asc(webPushSubscriptions.createdAt), asc(webPushSubscriptions.id));
    return { enabled: keys !== null, publicKey: keys?.publicKey ?? null, devices: rows.map(toDevice) };
  }

  async function add(companyId: string, userId: string, input: CreateWebPushDevice): Promise<WebPushDevice> {
    requireConfig();
    const { endpoint, keys } = input.subscription;
    const row = await withAudit(companyId, userId, "web_push_device.added", async (tx) => {
      const [existing] = await tx.select().from(webPushSubscriptions).where(eq(webPushSubscriptions.endpoint, endpoint)).for("update");
      if (existing && existing.userId !== userId && (existing.p256dhKey !== keys.p256dh || existing.authKey !== keys.auth)) {
        // The address belongs to someone else's device, and only that browser
        // holds its keys. The same browser with another account may take over.
        throw conflict("This device is registered to someone else");
      }
      if (existing?.userId === userId) {
        const [updated] = await tx.update(webPushSubscriptions).set({
          p256dhKey: keys.p256dh, authKey: keys.auth, deviceLabel: input.deviceLabel, updatedAt: new Date(now()),
        }).where(eq(webPushSubscriptions.id, existing.id)).returning();
        return updated!;
      }
      const [{ total }] = await tx.select({ total: count() }).from(webPushSubscriptions).where(eq(webPushSubscriptions.userId, userId));
      if (total >= WEB_PUSH_MAX_DEVICES_PER_USER) throw unprocessable("Too many devices. Remove one you no longer use.");
      // A new row, so notices queued for the previous person are dropped with theirs.
      if (existing) await tx.delete(webPushSubscriptions).where(eq(webPushSubscriptions.id, existing.id));
      const [created] = await tx.insert(webPushSubscriptions).values({
        userId, endpoint, p256dhKey: keys.p256dh, authKey: keys.auth, deviceLabel: input.deviceLabel,
      }).onConflictDoNothing().returning();
      if (!created) throw conflict("This device was just registered. Try again.");
      return created;
    });
    return toDevice(row);
  }

  /** The browser replaced a device's address. Only the device's own person can move it. */
  async function renew(userId: string, input: RenewWebPushDevice): Promise<WebPushDevice> {
    requireConfig();
    const [membership] = await db.select({ companyId: companyMemberships.companyId }).from(companyMemberships).where(and(
      eq(companyMemberships.principalType, "user"),
      eq(companyMemberships.principalId, userId),
      eq(companyMemberships.status, "active"),
    )).orderBy(asc(companyMemberships.createdAt)).limit(1);
    if (!membership) throw notFound("Device not found");
    const { endpoint, keys } = input.subscription;
    const row = await withAudit(membership.companyId, userId, "web_push_device.renewed", async (tx) => {
      if (endpoint !== input.previousEndpoint) {
        const [taken] = await tx.select({ id: webPushSubscriptions.id }).from(webPushSubscriptions).where(eq(webPushSubscriptions.endpoint, endpoint));
        if (taken) throw conflict("This device is already registered");
      }
      const [updated] = await tx.update(webPushSubscriptions)
        .set({ endpoint, p256dhKey: keys.p256dh, authKey: keys.auth, updatedAt: new Date(now()) })
        .where(and(eq(webPushSubscriptions.userId, userId), eq(webPushSubscriptions.endpoint, input.previousEndpoint)))
        .returning();
      if (!updated) throw notFound("Device not found");
      return updated;
    });
    return toDevice(row);
  }

  async function remove(companyId: string, userId: string, id: string): Promise<void> {
    await withAudit(companyId, userId, "web_push_device.removed", async (tx) => {
      const [removed] = await tx.delete(webPushSubscriptions)
        .where(and(eq(webPushSubscriptions.id, id), eq(webPushSubscriptions.userId, userId)))
        .returning({ id: webPushSubscriptions.id });
      if (!removed) throw notFound("Device not found");
      return removed;
    });
  }

  async function test(companyId: string, userId: string, id: string, url: string): Promise<WebPushTestResult> {
    const keys = requireConfig();
    const [device] = await db.select().from(webPushSubscriptions)
      .where(and(eq(webPushSubscriptions.id, id), eq(webPushSubscriptions.userId, userId)));
    if (!device) throw notFound("Device not found");
    const at = now();
    if (at - (lastTestAt.get(userId) ?? Number.NEGATIVE_INFINITY) < TEST_INTERVAL_MS) {
      throw tooManyRequests("Wait a few seconds before you send another test");
    }
    lastTestAt.set(userId, at);
    const outcome = await send(keys, device, {
      payload: JSON.stringify({
        version: 1, title: "Notifications work", body: "You will hear from Paperclip here when something waits for you.", url, tag: "test",
      }),
      topic: "paperclip-test",
      ttlSeconds: 60,
    });
    await withAudit(companyId, userId, "web_push_device.tested", async (tx) => {
      const same = and(eq(webPushSubscriptions.id, id), eq(webPushSubscriptions.endpoint, device.endpoint));
      if (outcome.kind === "gone") await tx.delete(webPushSubscriptions).where(same);
      else await tx.update(webPushSubscriptions)
        .set(outcome.kind === "sent" ? { lastSuccessAt: new Date(at) } : { lastFailureAt: new Date(at) }).where(same);
      return { id };
    });
    if (outcome.kind === "sent") return { delivered: true };
    return {
      delivered: false,
      reason: outcome.kind === "gone" ? "device_gone" : outcome.kind === "retry" ? "push_service_unavailable" : "push_service_rejected",
    };
  }

  return { status, add, renew, remove, test };
}
