-- Rollback for 0584_decision_evidence.sql (OSA-1431). NOT run by the migrator.
-- Roll the application code back first: the previous release names its insert
-- columns and ignores the new ones. Data written to the eleven columns since
-- the migration is lost; the live review state (issues.execution_state) is unchanged.
-- Idempotent, so a partial run can be repeated.
BEGIN;
DROP INDEX IF EXISTS "issue_execution_decisions_stage_attempt_uq";
ALTER TABLE "issue_execution_decisions" DROP CONSTRAINT IF EXISTS "issue_execution_decisions_candidate_doc_chk";
ALTER TABLE "issue_execution_decisions" DROP CONSTRAINT IF EXISTS "issue_execution_decisions_candidate_git_chk";
ALTER TABLE "issue_execution_decisions" DROP CONSTRAINT IF EXISTS "issue_execution_decisions_candidate_kind_chk";
ALTER TABLE "issue_execution_decisions"
  DROP COLUMN IF EXISTS "review_round",
  DROP COLUMN IF EXISTS "stage_attempt_id",
  DROP COLUMN IF EXISTS "review_attempt_id",
  DROP COLUMN IF EXISTS "scope_base_sha",
  DROP COLUMN IF EXISTS "scope_type",
  DROP COLUMN IF EXISTS "candidate_trust",
  DROP COLUMN IF EXISTS "candidate_generation",
  DROP COLUMN IF EXISTS "candidate_document_revision_id",
  DROP COLUMN IF EXISTS "candidate_repository_id",
  DROP COLUMN IF EXISTS "candidate_sha",
  DROP COLUMN IF EXISTS "candidate_kind";
COMMIT;
