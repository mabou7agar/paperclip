-- The company's connection to the OSARH platform API: base URL and the
-- service token (a company secret, never returned). Used by the customer
-- academy_action tool for owner-confirmed academy setting changes.
CREATE TABLE IF NOT EXISTS "company_osarh_api_connections" (
  "company_id" uuid PRIMARY KEY NOT NULL CONSTRAINT "company_osarh_api_connections_company_id_companies_id_fk" REFERENCES "companies"("id") ON DELETE CASCADE,
  "base_url" text NOT NULL,
  "token_secret_id" uuid CONSTRAINT "company_osarh_api_connections_token_secret_id_company_secrets_id_fk" REFERENCES "company_secrets"("id") ON DELETE SET NULL,
  "test_academy_id" text,
  "last_test_at" timestamp with time zone,
  "last_test_status" text,
  "last_test_message" text,
  "updated_by_user_id" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
