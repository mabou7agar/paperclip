-- A person can lend their own default AI account to one agent, so that agent's
-- runs for people without their own default (team members in chats) still run.
CREATE TABLE IF NOT EXISTS "ai_account_sponsors" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL REFERENCES "companies"("id") ON DELETE cascade,
	"agent_id" uuid NOT NULL REFERENCES "agents"("id") ON DELETE cascade,
	"provider" text NOT NULL,
	"sponsor_user_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_account_sponsors_provider_check" CHECK ("provider" in ('anthropic','openai','openrouter','xai','google','github'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "ai_account_sponsors_agent_provider_uq" ON "ai_account_sponsors" USING btree ("company_id","agent_id","provider");
