-- paperclip:migration-compat online_compatible: adds eleven nullable columns with no default (metadata only), three CHECKs that are NOT VALID and hold for every row the previous release writes (it never sets the new columns, so they stay null), and a partial unique index over stage_attempt_id, which the previous release never sets, so it cannot violate the index. issue_execution_decisions is a small, append-only table (one row per review decision), so the plain index build holds its lock only briefly. Rollback: packages/db/rollbacks/0584_decision_evidence/rollback.sql.
ALTER TABLE "issue_execution_decisions" ADD COLUMN "candidate_kind" text;--> statement-breakpoint
ALTER TABLE "issue_execution_decisions" ADD COLUMN "candidate_sha" text;--> statement-breakpoint
ALTER TABLE "issue_execution_decisions" ADD COLUMN "candidate_repository_id" text;--> statement-breakpoint
ALTER TABLE "issue_execution_decisions" ADD COLUMN "candidate_document_revision_id" uuid;--> statement-breakpoint
ALTER TABLE "issue_execution_decisions" ADD COLUMN "candidate_generation" integer;--> statement-breakpoint
ALTER TABLE "issue_execution_decisions" ADD COLUMN "candidate_trust" text;--> statement-breakpoint
ALTER TABLE "issue_execution_decisions" ADD COLUMN "scope_type" text;--> statement-breakpoint
ALTER TABLE "issue_execution_decisions" ADD COLUMN "scope_base_sha" text;--> statement-breakpoint
ALTER TABLE "issue_execution_decisions" ADD COLUMN "review_attempt_id" uuid;--> statement-breakpoint
ALTER TABLE "issue_execution_decisions" ADD COLUMN "stage_attempt_id" uuid;--> statement-breakpoint
ALTER TABLE "issue_execution_decisions" ADD COLUMN "review_round" integer;--> statement-breakpoint
CREATE UNIQUE INDEX "issue_execution_decisions_stage_attempt_uq" ON "issue_execution_decisions" USING btree ("issue_id","stage_attempt_id") WHERE "issue_execution_decisions"."stage_attempt_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "issue_execution_decisions" ADD CONSTRAINT "issue_execution_decisions_candidate_kind_chk" CHECK ("issue_execution_decisions"."candidate_kind" IS NULL OR "issue_execution_decisions"."candidate_kind" IN ('git_commit', 'document_revision')) NOT VALID;--> statement-breakpoint
ALTER TABLE "issue_execution_decisions" ADD CONSTRAINT "issue_execution_decisions_candidate_git_chk" CHECK ("issue_execution_decisions"."candidate_kind" IS DISTINCT FROM 'git_commit' OR ("issue_execution_decisions"."candidate_sha" ~ '^[a-f0-9]{40}$' AND "issue_execution_decisions"."candidate_document_revision_id" IS NULL)) NOT VALID;--> statement-breakpoint
ALTER TABLE "issue_execution_decisions" ADD CONSTRAINT "issue_execution_decisions_candidate_doc_chk" CHECK ("issue_execution_decisions"."candidate_kind" IS DISTINCT FROM 'document_revision' OR ("issue_execution_decisions"."candidate_document_revision_id" IS NOT NULL AND "issue_execution_decisions"."candidate_sha" IS NULL)) NOT VALID;