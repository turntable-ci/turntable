ALTER TABLE "job_attempts" ADD COLUMN "checkout_ms" bigint;--> statement-breakpoint
ALTER TABLE "job_attempts" ADD COLUMN "resolve_ms" bigint;--> statement-breakpoint
ALTER TABLE "job_attempts" ADD COLUMN "provider_create_ms" bigint;--> statement-breakpoint
ALTER TABLE "job_attempts" ADD COLUMN "upload_ms" bigint;--> statement-breakpoint
ALTER TABLE "job_attempts" ADD COLUMN "setup_ms" bigint;