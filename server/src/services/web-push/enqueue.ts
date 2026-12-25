import { and, eq, inArray } from "drizzle-orm";
import { webPushDeliveries, webPushSubscriptions, type Db } from "@paperclipai/db";
import { logger } from "../../middleware/logger.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "../delivery-work-notifications.js";
import { chooseCardRecipient, loadWaitingCard, type WebPushSource } from "./cards.js";
import { readWebPushConfig } from "./config.js";

/** Approvals are linked to their task just after they are created; wait for the link before checking access. */
const APPROVAL_LINK_DELAY_MS = 5_000;

type EnqueueOptions = {
  /** The card was closed and waits again, so it may notify again. */
  reopened?: boolean;
};

/**
 * Records, with the card itself, that its recipient's devices should be told.
 * Nothing is sent here: the worker sends after the commit. Safe to repeat; the
 * unique index keeps one row per card and device. The work runs in a savepoint,
 * so a failure never rolls back the card.
 */
export async function enqueueCardWebPush(db: Pick<Db, "transaction">, source: WebPushSource, options: EnqueueOptions = {}): Promise<void> {
  if (!readWebPushConfig()) return;
  try {
    await db.transaction(async (transaction) => {
      const tx = transaction as unknown as Db;
      const [anyDevice] = await tx.select({ id: webPushSubscriptions.id }).from(webPushSubscriptions).limit(1);
      if (!anyDevice) return;
      const card = await loadWaitingCard(tx, source);
      const userId = card && await chooseCardRecipient(tx, card);
      if (!userId) return;
      const devices = await tx.select({ id: webPushSubscriptions.id }).from(webPushSubscriptions)
        .where(eq(webPushSubscriptions.userId, userId));
      if (devices.length === 0) return;
      await notifyDeliveryWork(tx, DELIVERY_QUEUES.webPush);
      if (options.reopened) {
        await tx.delete(webPushDeliveries).where(and(
          eq(webPushDeliveries.sourceKind, source.sourceKind),
          eq(webPushDeliveries.sourceId, source.sourceId),
          inArray(webPushDeliveries.status, ["sent", "skipped", "failed"]),
        ));
      }
      const nextAttemptAt = new Date(Date.now() + (source.sourceKind === "approval" ? APPROVAL_LINK_DELAY_MS : 0));
      await tx.insert(webPushDeliveries).values(devices.map((device) => ({
        companyId: source.companyId,
        subscriptionId: device.id,
        sourceKind: source.sourceKind,
        sourceId: source.sourceId,
        nextAttemptAt,
      }))).onConflictDoNothing();
    });
  } catch (error) {
    logger.warn(
      { sourceKind: source.sourceKind, sourceId: source.sourceId, errorName: error instanceof Error ? error.name : "unknown" },
      "Phone notification skipped",
    );
  }
}

export function enqueueInteractionWebPush(db: Pick<Db, "transaction">, interaction: { id: string; companyId: string }, options?: EnqueueOptions) {
  return enqueueCardWebPush(db, { companyId: interaction.companyId, sourceKind: "issue_thread_interaction", sourceId: interaction.id }, options);
}

export function enqueueApprovalWebPush(db: Pick<Db, "transaction">, approval: { id: string; companyId: string }, options?: EnqueueOptions) {
  return enqueueCardWebPush(db, { companyId: approval.companyId, sourceKind: "approval", sourceId: approval.id }, options);
}
