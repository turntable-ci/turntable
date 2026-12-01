ALTER TABLE "api_tokens" ADD COLUMN "max_runs_per_hour" integer;--> statement-breakpoint
ALTER TABLE "api_tokens" ADD COLUMN "max_sandbox_minutes_per_day" integer;--> statement-breakpoint
ALTER TABLE "api_tokens" ADD COLUMN "runs_window_start" bigint;--> statement-breakpoint
ALTER TABLE "api_tokens" ADD COLUMN "runs_window_count" integer DEFAULT 0 NOT NULL;