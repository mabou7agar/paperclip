import { index, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";

export type EvidenceMirrorDestination = { endpoint: string; bucket: string; prefix: string };

/**
 * One row per evidence-bucket copy. Written before the copy is sent, so a deletion
 * that races the upload can always find and remove it, at the destination it was
 * made in. Holds no credentials.
 */
export const evidenceMirrorCopies = pgTable(
  "evidence_mirror_copies",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull(),
    objectKey: text("object_key").notNull(),
    destination: jsonb("destination").$type<EvidenceMirrorDestination>().notNull(),
    state: text("state").$type<"uploading" | "present" | "deleting">().notNull().default("uploading"),
    /** When the upload finished (landed, or failed/aborted and so ambiguous). Null while it may still be in flight. */
    settledAt: timestamp("settled_at", { withTimezone: true }),
    putOutcome: text("put_outcome").$type<"landed" | "failed">(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("evidence_mirror_copies_company_key_uq").on(table.companyId, table.objectKey),
    index("evidence_mirror_copies_state_idx").on(table.state, table.createdAt),
  ],
);
