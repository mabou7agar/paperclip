-- OSA-960 X04: durable cross-run record of brokered workspace commands.
-- Additive only. No existing table or row changes. Only runs admitted in
-- broker mode write rows, and broker mode is off unless an operator seals a
-- policy, so legacy runs never read or write this table.
-- Rollback: stop writers that run with a sealed broker policy, then
-- DROP TABLE "native_workspace_command_operations"; no other object depends on it.
CREATE TABLE IF NOT EXISTS "native_workspace_command_operations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"issue_id" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"record_version" integer DEFAULT 1 NOT NULL,
	"grant_id" text NOT NULL,
	"call_key" text NOT NULL,
	"workspace_key" text NOT NULL,
	"workspace_generation" integer NOT NULL,
	"vector_id" text NOT NULL,
	"vector_digest" text NOT NULL,
	"policy_digest" text NOT NULL,
	"state" text NOT NULL,
	"container_id" text,
	"start_token_id" text,
	"start_token_expires_at" timestamp with time zone,
	"lease_expires_at" timestamp with time zone,
	"broker_sequence" integer DEFAULT 0 NOT NULL,
	"result" jsonb,
	"quarantine_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "native_workspace_command_operations_state_check" CHECK ("native_workspace_command_operations"."state" in ('intent', 'published', 'start_authorized', 'started', 'exited', 'stopped', 'collected', 'torn_down', 'not_started', 'unknown', 'quarantined')),
	CONSTRAINT "native_workspace_command_operations_grant_id_check" CHECK ("native_workspace_command_operations"."grant_id" ~ '^[a-f0-9]{32}$'),
	CONSTRAINT "native_workspace_command_operations_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action,
	CONSTRAINT "native_workspace_command_operations_run_owner_fk" FOREIGN KEY ("company_id","issue_id","run_id") REFERENCES "public"."heartbeat_runs"("company_id","native_issue_id","id") ON DELETE no action ON UPDATE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "native_workspace_command_operations_grant_idx" ON "native_workspace_command_operations" USING btree ("grant_id");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "native_workspace_command_operations_run_call_idx" ON "native_workspace_command_operations" USING btree ("run_id","call_key");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "native_workspace_command_operations_active_workspace_idx" ON "native_workspace_command_operations" USING btree ("company_id","workspace_key") WHERE "native_workspace_command_operations"."state" not in ('not_started', 'torn_down');
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "native_workspace_command_operations_company_state_idx" ON "native_workspace_command_operations" USING btree ("company_id","state");
