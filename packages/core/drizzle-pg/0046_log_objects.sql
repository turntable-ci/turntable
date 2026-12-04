CREATE TABLE "log_objects" (
	"org_id" text NOT NULL,
	"project_id" text NOT NULL,
	"attempt_id" text NOT NULL,
	"object_key" text NOT NULL,
	"chunks" bigint NOT NULL,
	"size" bigint NOT NULL,
	"stored_bytes" bigint NOT NULL,
	"object_bytes" bigint NOT NULL,
	"sha256" text NOT NULL,
	"members" text NOT NULL,
	"created_at" bigint NOT NULL,
	CONSTRAINT "log_objects_attempt_id_pk" PRIMARY KEY("attempt_id")
);
--> statement-breakpoint
ALTER TABLE "log_objects" ADD CONSTRAINT "log_objects_attempt_id_org_id_project_id_job_attempts_id_org_id_project_id_fk" FOREIGN KEY ("attempt_id","org_id","project_id") REFERENCES "public"."job_attempts"("id","org_id","project_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "log_objects_org_idx" ON "log_objects" USING btree ("org_id","project_id");--> statement-breakpoint
CREATE INDEX "log_objects_created_idx" ON "log_objects" USING btree ("created_at");