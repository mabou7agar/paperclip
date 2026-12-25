-- Rollback for 0584_decision_evidence.sql (OSA-1431). NOT run by the migrator.
-- Roll the application code back first: the previous release names its insert
-- columns and ignores the new ones. Data written to the eleven columns since
-- the migration is lost; the live review state (issues.execution_state) is unchanged.
-- The last statement removes the migration's row from the migrator's history table.
-- Without it Paperclip keeps 0584 as applied and never re-runs it after a redeploy.
-- The hash is the SHA-256 of 0584_decision_evidence.sql; if that file changes, change it here.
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
DO $$
DECLARE history_schema text;
BEGIN
  -- Same lookup as the migrator: the "drizzle" schema first, then "public".
  SELECT n.nspname INTO history_schema
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE c.relname = '__drizzle_migrations' AND c.relkind = 'r' AND n.nspname IN ('drizzle', 'public')
   ORDER BY (n.nspname = 'drizzle') DESC LIMIT 1;
  IF history_schema IS NOT NULL THEN
    EXECUTE format('DELETE FROM %I.__drizzle_migrations WHERE hash = %L', history_schema,
      'f2fed528d4ea74118fb594ea0101f30faa84d32f889091f5332385a3ff3b8dfc');
  END IF;
END $$;
COMMIT;
