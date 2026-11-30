ALTER TABLE "job_attempts" ADD COLUMN "check_queued_at" bigint;--> statement-breakpoint
ALTER TABLE "job_attempts" ADD COLUMN "check_queued_mode" text;