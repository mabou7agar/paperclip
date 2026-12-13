-- A company's read-only connection to an external database (OSARH MySQL behind
-- an SSH jump host). Secrets are company_secrets references, never values.
CREATE TABLE "external_database_connections" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "company_id" uuid NOT NULL CONSTRAINT "external_database_connections_company_id_companies_id_fk" REFERENCES "companies"("id") ON DELETE CASCADE,
  "provider" text DEFAULT 'osarh_mysql' NOT NULL,
  "name" text NOT NULL,
  "config" jsonb NOT NULL,
  "ssh_private_key_secret_id" uuid CONSTRAINT "external_database_connections_ssh_private_key_secret_id_company_secrets_id_fk" REFERENCES "company_secrets"("id") ON DELETE SET NULL,
  "mysql_password_secret_id" uuid CONSTRAINT "external_database_connections_mysql_password_secret_id_company_secrets_id_fk" REFERENCES "company_secrets"("id") ON DELETE SET NULL,
  "ssh_public_key" text,
  "ssh_host_key_fingerprint" text,
  "ssh_host_key_pinned_at" timestamp with time zone,
  "ssh_host_key_pinned_by_user_id" text,
  "observed_host_key_fingerprint" text,
  "status" text DEFAULT 'draft' NOT NULL,
  "revision" integer DEFAULT 1 NOT NULL,
  "last_test_at" timestamp with time zone,
  "last_test_status" text,
  "last_test_message" text,
  "created_by_user_id" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "external_database_connections_provider_check" CHECK ("external_database_connections"."provider" in ('osarh_mysql')),
  CONSTRAINT "external_database_connections_status_check" CHECK ("external_database_connections"."status" in ('draft', 'ready', 'error'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "external_database_connections_company_provider_uq" ON "external_database_connections" USING btree ("company_id", "provider");
--> statement-breakpoint
CREATE INDEX "external_database_connections_company_idx" ON "external_database_connections" USING btree ("company_id");
