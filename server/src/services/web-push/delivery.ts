import { and, desc, eq, gt, inArray, lte, min, sql } from "drizzle-orm";
import { webPushDeliveries, webPushSubscriptions, type Db } from "@paperclipai/db";
import { logger } from "../../middleware/logger.js";
import { attentionService } from "../attention.js";
import { registerChatQueueWork } from "../chat-delivery-work.js";
import type { createDeliveryWorkCoordinator } from "../delivery-work-coordinator.js";
import { DELIVERY_QUEUES } from "../delivery-work-notifications.js";
import {
  cardNotification,
  cardTag,
  cardTopic,
  loadWaitingCard,
  mayReceiveCard,
  settledCards,
  webPushActor,
} from "./cards.js";
import { readWebPushConfig, type WebPushConfig } from "./config.js";
import { createWebPushTransport, type WebPushSend } from "./transport.js";

type DeliveryRow = typeof webPushDeliveries.$inferSelect;

const BATCH_SIZE = 10;
/** Longer than a send can take, so only a stopped worker's claim is taken over. */
export const WEB_PUSH_CLAIM_MS = 60_000;
/** Waits before attempts 2 to 5. A `Retry-After` can lengthen a wait. */
export const WEB_PUSH_RETRY_DELAYS_MS = [30_000, 2 * 60_000, 10 * 60_000, 30 * 60_000] as const;
const MAX_RETRY_AFTER_MS = 60 * 60_000;
export const WEB_PUSH_MAX_ATTEMPTS = WEB_PUSH_RETRY_DELAYS_MS.length + 1;
/** A phone that was off still learns about the card when it returns. */
const MESSAGE_TTL_SECONDS = 2 * 24 * 60 * 60;
/** A notice this late is no longer news; the card itself stays in the app. */
const MAX_AGE_MS = 24 * 60 * 60_000;
const CLOSE_LOOKBACK_MS = 7 * 24 * 60 * 60_000;
const CLOSE_LIMIT = 20;

export interface WebPushDeliveryOptions {
  send?: WebPushSend;
  now?: () => Date;
  config?: () => WebPushConfig | null;
  /** The number the app shows on its badge. */
  waitingCount?: (companyId: string, userId: string) => Promise<number>;
}

export function webPushDeliveryService(db: Db, options: WebPushDeliveryOptions = {}) {
  const send = options.send ?? createWebPushTransport();
  const now = options.now ?? (() => new Date());
  const config = options.config ?? (() => readWebPushConfig());
  const waitingCount = options.waitingCount ?? (async (companyId, userId) =>
    (await attentionService(db).summary(companyId, { userId, actor: webPushActor(userId) })).deskBadgeCount);

  /** Marks due rows as being sent, before anything leaves the server. */
  async function claimDue(): Promise<DeliveryRow[]> {
    const at = now();
    const due = db.select({ id: webPushDeliveries.id }).from(webPushDeliveries)
      .where(and(inArray(webPushDeliveries.status, ["pending", "sending"]), lte(webPushDeliveries.nextAttemptAt, at)))
      .orderBy(webPushDeliveries.nextAttemptAt)
      .limit(BATCH_SIZE)
      .for("update", { skipLocked: true });
    return db.update(webPushDeliveries).set({
      status: "sending",
      attempts: sql`${webPushDeliveries.attempts} + 1`,
      nextAttemptAt: new Date(at.getTime() + WEB_PUSH_CLAIM_MS),
      updatedAt: at,
    }).where(inArray(webPushDeliveries.id, due)).returning();
  }

  async function settle(row: DeliveryRow, change: Partial<typeof webPushDeliveries.$inferInsert>) {
    // The attempt number fences off a worker whose claim was taken over.
    await db.update(webPushDeliveries).set({ ...change, updatedAt: now() }).where(and(
      eq(webPushDeliveries.id, row.id),
      eq(webPushDeliveries.status, "sending"),
      eq(webPushDeliveries.attempts, row.attempts),
    ));
  }

  /** Earlier notices on this device whose cards are answered; the worker script closes them with this message. */
  async function tagsToClose(row: DeliveryRow): Promise<string[]> {
    const earlier = await db.select({
      companyId: webPushDeliveries.companyId,
      sourceKind: webPushDeliveries.sourceKind,
      sourceId: webPushDeliveries.sourceId,
    }).from(webPushDeliveries).where(and(
      eq(webPushDeliveries.subscriptionId, row.subscriptionId),
      eq(webPushDeliveries.status, "sent"),
      gt(webPushDeliveries.sentAt, new Date(now().getTime() - CLOSE_LOOKBACK_MS)),
    )).orderBy(desc(webPushDeliveries.sentAt)).limit(CLOSE_LIMIT);
    return (await settledCards(db, earlier)).map(cardTag);
  }

  async function deliver(row: DeliveryRow, keys: WebPushConfig): Promise<void> {
    if (row.attempts > WEB_PUSH_MAX_ATTEMPTS) return settle(row, { status: "failed", lastErrorCode: "attempts_exhausted" });
    if (now().getTime() - row.createdAt.getTime() > MAX_AGE_MS) return settle(row, { status: "skipped", lastErrorCode: "too_old" });
    const [device] = await db.select().from(webPushSubscriptions).where(eq(webPushSubscriptions.id, row.subscriptionId));
    if (!device) return;
    const card = await loadWaitingCard(db, row);
    if (!card) return settle(row, { status: "skipped", lastErrorCode: "no_longer_waiting" });
    if (!await mayReceiveCard(db, card, device.userId)) return settle(row, { status: "skipped", lastErrorCode: "not_a_recipient" });
    const [close, badge] = await Promise.all([
      tagsToClose(row),
      waitingCount(row.companyId, device.userId).catch(() => null),
    ]);
    const outcome = await send(keys, device, {
      payload: JSON.stringify({ version: 1, ...cardNotification(card), ...(badge === null ? {} : { badge }), ...(close.length > 0 ? { close } : {}) }),
      topic: cardTopic(card),
      ttlSeconds: MESSAGE_TTL_SECONDS,
    });
    const at = now();
    if (outcome.kind === "sent") {
      await settle(row, { status: "sent", sentAt: at, lastErrorCode: null });
      await db.update(webPushSubscriptions).set({ lastSuccessAt: at }).where(eq(webPushSubscriptions.id, device.id));
      return;
    }
    if (outcome.kind === "gone") {
      // Match the address too: the browser may have renewed it meanwhile.
      const removed = await db.delete(webPushSubscriptions)
        .where(and(eq(webPushSubscriptions.id, device.id), eq(webPushSubscriptions.endpoint, device.endpoint)))
        .returning({ id: webPushSubscriptions.id });
      if (removed.length === 0) await settle(row, { status: "pending", nextAttemptAt: at });
      return;
    }
    await db.update(webPushSubscriptions).set({ lastFailureAt: at }).where(eq(webPushSubscriptions.id, device.id));
    if (outcome.kind === "retry" && row.attempts < WEB_PUSH_MAX_ATTEMPTS) {
      const delay = Math.max(WEB_PUSH_RETRY_DELAYS_MS[row.attempts - 1]!, Math.min(outcome.retryAfterMs ?? 0, MAX_RETRY_AFTER_MS));
      await settle(row, { status: "pending", nextAttemptAt: new Date(at.getTime() + delay), lastErrorCode: outcome.code });
      return;
    }
    await settle(row, { status: "failed", lastErrorCode: outcome.code });
    logger.warn({ deliveryId: row.id, code: outcome.code }, "Phone notification failed");
  }

  /** Sends everything that is due. Each row settles on its own. */
  async function processDue(): Promise<void> {
    const keys = config();
    if (!keys) return;
    for (;;) {
      const rows = await claimDue();
      const results = await Promise.allSettled(rows.map((row) => deliver(row, keys)));
      for (const [index, result] of results.entries()) {
        // The claim expires and the row is tried again, up to the attempt limit.
        if (result.status === "rejected") logger.warn({ deliveryId: rows[index]!.id }, "Phone notification attempt did not finish");
      }
      if (rows.length < BATCH_SIZE) return;
    }
  }

  /** When the next row is due, or null when there is nothing to do. */
  async function nextDueAt(): Promise<number | null> {
    if (!config()) return null;
    const [row] = await db.select({ at: min(webPushDeliveries.nextAttemptAt) }).from(webPushDeliveries)
      .where(inArray(webPushDeliveries.status, ["pending", "sending"]));
    return row?.at ? row.at.getTime() : null;
  }

  return { processDue, nextDueAt };
}

/** Wakes on committed cards and on the next retry. An empty outbox schedules nothing. */
export function registerWebPushDeliveryWork(
  coordinator: ReturnType<typeof createDeliveryWorkCoordinator>,
  service: Pick<ReturnType<typeof webPushDeliveryService>, "processDue" | "nextDueAt">,
  canRun: () => boolean,
) {
  return registerChatQueueWork(coordinator, {
    queue: DELIVERY_QUEUES.webPush,
    run: service.processDue,
    next: service.nextDueAt,
  }, canRun);
}
