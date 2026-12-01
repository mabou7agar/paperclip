import { sql } from "drizzle-orm";
import { check, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import type { AiProvider } from "@paperclipai/shared";
import { agents } from "./agents.js";
import { companies } from "./companies.js";

/**
 * A person lends their own default AI account to one agent: when that agent
 * runs for someone without a default for this provider (a team member writing
 * in a chat), the run uses the sponsor's default instead of failing. Only the
 * sponsor can create the row (see routes/ai-connections.ts); the run's
 * responsible user, and every permission tied to it, stays the requester.
 */
export const aiAccountSponsors = pgTable("ai_account_sponsors", {
  id: uuid("id").primaryKey().defaultRandom(),
  companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
  agentId: uuid("agent_id").notNull().references(() => agents.id, { onDelete: "cascade" }),
  provider: text("provider").$type<AiProvider>().notNull(),
  sponsorUserId: text("sponsor_user_id").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  uniqueIndex("ai_account_sponsors_agent_provider_uq").on(t.companyId, t.agentId, t.provider),
  check("ai_account_sponsors_provider_check", sql`${t.provider} in ('anthropic','openai','openrouter','xai','google','github')`),
]);
