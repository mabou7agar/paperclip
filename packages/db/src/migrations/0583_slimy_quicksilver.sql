CREATE TABLE "evidence_mirror_copies" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"object_key" text NOT NULL,
	"destination" jsonb NOT NULL,
	"state" text DEFAULT 'uploading' NOT NULL,
	"settled_at" timestamp with time zone,
	"put_outcome" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "evidence_mirror_copies_company_key_uq" ON "evidence_mirror_copies" USING btree ("company_id","object_key");--> statement-breakpoint
CREATE INDEX "evidence_mirror_copies_state_idx" ON "evidence_mirror_copies" USING btree ("state","created_at");