import { sql } from "drizzle-orm";
import { check, index, integer, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { companies } from "./companies.js";
import { issues } from "./issues.js";
import { agents } from "./agents.js";
import { heartbeatRuns } from "./heartbeat_runs.js";

export const issueExecutionDecisions = pgTable(
  "issue_execution_decisions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id),
    issueId: uuid("issue_id").notNull().references(() => issues.id, { onDelete: "cascade" }),
    stageId: uuid("stage_id").notNull(),
    stageType: text("stage_type").notNull(),
    actorAgentId: uuid("actor_agent_id").references(() => agents.id),
    actorUserId: text("actor_user_id"),
    outcome: text("outcome").notNull(),
    body: text("body").notNull(),
    createdByRunId: uuid("created_by_run_id").references(() => heartbeatRuns.id, { onDelete: "set null" }),
    // Review evidence (OSA-1431). All nullable: a row written before this
    // existed has none of it and counts as "no evidence". Written only by the
    // server's insert helper, copied from the candidate the transition validated.
    candidateKind: text("candidate_kind"),
    candidateSha: text("candidate_sha"),
    candidateRepositoryId: text("candidate_repository_id"),
    // No foreign key: an audit row outlives document revision cleanup.
    candidateDocumentRevisionId: uuid("candidate_document_revision_id"),
    candidateGeneration: integer("candidate_generation"),
    candidateTrust: text("candidate_trust"),
    scopeType: text("scope_type"),
    scopeBaseSha: text("scope_base_sha"),
    reviewAttemptId: uuid("review_attempt_id"),
    stageAttemptId: uuid("stage_attempt_id"),
    reviewRound: integer("review_round"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    companyIssueIdx: index("issue_execution_decisions_company_issue_idx").on(table.companyId, table.issueId),
    stageIdx: index("issue_execution_decisions_stage_idx").on(table.issueId, table.stageId, table.createdAt),
    // One decision consumes one stage attempt; the backstop for two decisions at once.
    stageAttemptUq: uniqueIndex("issue_execution_decisions_stage_attempt_uq")
      .on(table.issueId, table.stageAttemptId)
      .where(sql`${table.stageAttemptId} IS NOT NULL`),
    candidateKindCheck: check(
      "issue_execution_decisions_candidate_kind_chk",
      sql`${table.candidateKind} IS NULL OR ${table.candidateKind} IN ('git_commit', 'document_revision')`,
    ),
    candidateGitShapeCheck: check(
      "issue_execution_decisions_candidate_git_chk",
      sql`${table.candidateKind} IS DISTINCT FROM 'git_commit' OR (${table.candidateSha} ~ '^[a-f0-9]{40}$' AND ${table.candidateDocumentRevisionId} IS NULL)`,
    ),
    candidateDocumentShapeCheck: check(
      "issue_execution_decisions_candidate_doc_chk",
      sql`${table.candidateKind} IS DISTINCT FROM 'document_revision' OR (${table.candidateDocumentRevisionId} IS NOT NULL AND ${table.candidateSha} IS NULL)`,
    ),
  }),
);
