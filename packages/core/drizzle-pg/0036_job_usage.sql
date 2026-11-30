CREATE TABLE "job_usage" (
	"attempt_id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"project_id" text NOT NULL,
	"job_id" text NOT NULL,
	"provider" text NOT NULL,
	"container_type" text,
	"size_class" text,
	"cpus" bigint,
	"memory_mb" bigint,
	"disk_gb" bigint,
	"region" text,
	"day" text NOT NULL,
	"create_to_ready_ms" bigint,
	"wall_ms" bigint NOT NULL,
	"est_cost_micro_usd" bigint,
	"created_at" bigint DEFAULT ((extract(epoch from now()) * 1000)::bigint) NOT NULL
);
--> statement-breakpoint
ALTER TABLE "job_attempts" ADD COLUMN "sandbox_class" text;--> statement-breakpoint
ALTER TABLE "job_attempts" ADD COLUMN "sandbox_cpus" bigint;--> statement-breakpoint
ALTER TABLE "job_attempts" ADD COLUMN "sandbox_memory_mb" bigint;--> statement-breakpoint
ALTER TABLE "job_attempts" ADD COLUMN "sandbox_disk_gb" bigint;--> statement-breakpoint
ALTER TABLE "job_attempts" ADD COLUMN "sandbox_ready_at" bigint;--> statement-breakpoint
ALTER TABLE "job_usage" ADD CONSTRAINT "job_usage_attempt_id_org_id_project_id_job_attempts_id_org_id_project_id_fk" FOREIGN KEY ("attempt_id","org_id","project_id") REFERENCES "public"."job_attempts"("id","org_id","project_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "job_usage_org_day_idx" ON "job_usage" USING btree ("org_id","day","provider");--> statement-breakpoint
CREATE INDEX "job_usage_provider_day_idx" ON "job_usage" USING btree ("provider","day");