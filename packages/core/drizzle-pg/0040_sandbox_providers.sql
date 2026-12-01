CREATE TABLE "sandbox_providers" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"kind" text NOT NULL,
	"auth_method" text,
	"config" text DEFAULT '{}' NOT NULL,
	"credential_ref" text,
	"classes" text DEFAULT '{}' NOT NULL,
	"limits" text DEFAULT '{}' NOT NULL,
	"available_to" text DEFAULT 'none' NOT NULL,
	"state" text DEFAULT 'active' NOT NULL,
	"locked" boolean DEFAULT false NOT NULL,
	"created_by" text NOT NULL,
	"created_at" bigint DEFAULT ((extract(epoch from now()) * 1000)::bigint) NOT NULL,
	"updated_at" bigint DEFAULT ((extract(epoch from now()) * 1000)::bigint) NOT NULL,
	CONSTRAINT "sandbox_providers_name_unique" UNIQUE("name"),
	CONSTRAINT "sandbox_providers_state_check" CHECK (state IN ('active', 'draining', 'disabled'))
);
--> statement-breakpoint
ALTER TABLE "job_attempts" ADD COLUMN "provider_kind" text;