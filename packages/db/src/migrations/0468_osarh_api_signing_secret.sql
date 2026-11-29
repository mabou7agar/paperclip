-- OSARH API requests are signed (X-Osarh-Signature) with a second company
-- secret, and owner verification needs the academies' default country for
-- national-form phone numbers (null means 966).
ALTER TABLE "company_osarh_api_connections" ADD COLUMN IF NOT EXISTS "signing_secret_id" uuid CONSTRAINT "company_osarh_api_connections_signing_secret_id_company_secrets_id_fk" REFERENCES "company_secrets"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "company_osarh_api_connections" ADD COLUMN IF NOT EXISTS "default_country_code" text;
