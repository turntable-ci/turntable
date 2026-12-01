CREATE TABLE "feedback" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"project_id" text,
	"principal_kind" text NOT NULL,
	"principal_id" text NOT NULL,
	"kind" text NOT NULL,
	"text" text NOT NULL,
	"run_id" text,
	"job_id" text,
	"status" text DEFAULT 'new' NOT NULL,
	"triage_note" text,
	"triaged_by" text,
	"triaged_at" bigint,
	"created_at" bigint DEFAULT ((extract(epoch from now()) * 1000)::bigint) NOT NULL,
	CONSTRAINT "feedback_kind_check" CHECK (kind IN ('bug', 'friction', 'idea', 'praise', 'other')),
	CONSTRAINT "feedback_status_check" CHECK (status IN ('new', 'triaged', 'dismissed'))
);
--> statement-breakpoint
ALTER TABLE "feedback" ADD CONSTRAINT "feedback_org_id_orgs_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."orgs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "feedback_status_idx" ON "feedback" USING btree ("status","created_at");--> statement-breakpoint
CREATE INDEX "feedback_org_idx" ON "feedback" USING btree ("org_id","created_at");