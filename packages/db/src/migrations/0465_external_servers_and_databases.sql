-- Servers and databases as separate lists. A company keeps SSH servers (each
-- optionally reached through one other server) and read-only databases, each
-- reached through one of those servers or directly. Secrets are
-- company_secrets references, never values. external_database_connections
-- was empty when this ran, so its inline SSH columns are dropped outright.
CREATE TABLE "external_servers" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "company_id" uuid NOT NULL CONSTRAINT "external_servers_company_id_companies_id_fk" REFERENCES "companies"("id") ON DELETE CASCADE,
  "name" text NOT NULL,
  "host" text NOT NULL,
  "port" integer DEFAULT 22 NOT NULL,
  "username" text NOT NULL,
  "private_key_secret_id" uuid CONSTRAINT "external_servers_private_key_secret_id_company_secrets_id_fk" REFERENCES "company_secrets"("id") ON DELETE SET NULL,
  "public_key" text,
  "host_key_fingerprint" text,
  "host_key_pinned_at" timestamp with time zone,
  "host_key_pinned_by_user_id" text,
  "observed_host_key_fingerprint" text,
  "via_server_id" uuid CONSTRAINT "external_servers_via_server_id_external_servers_id_fk" REFERENCES "external_servers"("id") ON DELETE RESTRICT,
  "notes" text,
  "enabled" boolean DEFAULT true NOT NULL,
  "status" text DEFAULT 'draft' NOT NULL,
  "revision" integer DEFAULT 1 NOT NULL,
  "last_test_at" timestamp with time zone,
  "last_test_status" text,
  "last_test_message" text,
  "created_by_user_id" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "external_servers_status_check" CHECK ("external_servers"."status" in ('draft', 'ready', 'error')),
  CONSTRAINT "external_servers_via_not_self_check" CHECK ("external_servers"."via_server_id" is null or "external_servers"."via_server_id" <> "external_servers"."id")
);
--> statement-breakpoint
CREATE UNIQUE INDEX "external_servers_company_name_uq" ON "external_servers" USING btree ("company_id", "name");
--> statement-breakpoint
CREATE INDEX "external_servers_company_idx" ON "external_servers" USING btree ("company_id");
--> statement-breakpoint
CREATE INDEX "external_servers_via_server_idx" ON "external_servers" USING btree ("via_server_id");
--> statement-breakpoint
DROP INDEX IF EXISTS "external_database_connections_company_provider_uq";
--> statement-breakpoint
ALTER TABLE "external_database_connections" DROP COLUMN IF EXISTS "ssh_private_key_secret_id";
--> statement-breakpoint
ALTER TABLE "external_database_connections" DROP COLUMN IF EXISTS "ssh_public_key";
--> statement-breakpoint
ALTER TABLE "external_database_connections" DROP COLUMN IF EXISTS "ssh_host_key_fingerprint";
--> statement-breakpoint
ALTER TABLE "external_database_connections" DROP COLUMN IF EXISTS "ssh_host_key_pinned_at";
--> statement-breakpoint
ALTER TABLE "external_database_connections" DROP COLUMN IF EXISTS "ssh_host_key_pinned_by_user_id";
--> statement-breakpoint
ALTER TABLE "external_database_connections" DROP COLUMN IF EXISTS "observed_host_key_fingerprint";
--> statement-breakpoint
ALTER TABLE "external_database_connections" RENAME COLUMN "mysql_password_secret_id" TO "password_secret_id";
--> statement-breakpoint
ALTER TABLE "external_database_connections" RENAME CONSTRAINT "external_database_connections_mysql_password_secret_id_company_secrets_id_fk" TO "external_database_connections_password_secret_id_company_secrets_id_fk";
--> statement-breakpoint
ALTER TABLE "external_database_connections" ADD COLUMN "engine" text DEFAULT 'mysql' NOT NULL;
--> statement-breakpoint
ALTER TABLE "external_database_connections" ADD COLUMN "server_id" uuid;
--> statement-breakpoint
ALTER TABLE "external_database_connections" ADD COLUMN "enabled" boolean DEFAULT true NOT NULL;
--> statement-breakpoint
ALTER TABLE "external_database_connections" ADD CONSTRAINT "external_database_connections_server_id_external_servers_id_fk" FOREIGN KEY ("server_id") REFERENCES "public"."external_servers"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "external_database_connections" ADD CONSTRAINT "external_database_connections_engine_check" CHECK ("external_database_connections"."engine" in ('mysql'));
--> statement-breakpoint
CREATE UNIQUE INDEX "external_database_connections_company_name_uq" ON "external_database_connections" USING btree ("company_id", "name");
--> statement-breakpoint
CREATE INDEX "external_database_connections_server_idx" ON "external_database_connections" USING btree ("server_id");
--> statement-breakpoint
CREATE TABLE "company_academy_data_sources" (
  "company_id" uuid PRIMARY KEY NOT NULL CONSTRAINT "company_academy_data_sources_company_id_companies_id_fk" REFERENCES "companies"("id") ON DELETE CASCADE,
  "database_id" uuid NOT NULL CONSTRAINT "company_academy_data_sources_database_id_external_database_connections_id_fk" REFERENCES "external_database_connections"("id") ON DELETE RESTRICT,
  "updated_by_user_id" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
