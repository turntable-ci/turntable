ALTER TABLE `api_tokens` ADD `max_runs_per_hour` integer;--> statement-breakpoint
ALTER TABLE `api_tokens` ADD `max_sandbox_minutes_per_day` integer;--> statement-breakpoint
ALTER TABLE `api_tokens` ADD `runs_window_start` integer;--> statement-breakpoint
ALTER TABLE `api_tokens` ADD `runs_window_count` integer DEFAULT 0 NOT NULL;