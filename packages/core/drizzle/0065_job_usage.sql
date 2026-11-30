CREATE TABLE `job_usage` (
	`attempt_id` text PRIMARY KEY NOT NULL,
	`org_id` text NOT NULL,
	`project_id` text NOT NULL,
	`job_id` text NOT NULL,
	`provider` text NOT NULL,
	`container_type` text,
	`size_class` text,
	`cpus` integer,
	`memory_mb` integer,
	`disk_gb` integer,
	`region` text,
	`day` text NOT NULL,
	`create_to_ready_ms` integer,
	`wall_ms` integer NOT NULL,
	`est_cost_micro_usd` integer,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	FOREIGN KEY (`attempt_id`,`org_id`,`project_id`) REFERENCES `job_attempts`(`id`,`org_id`,`project_id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `job_usage_org_day_idx` ON `job_usage` (`org_id`,`day`,`provider`);--> statement-breakpoint
CREATE INDEX `job_usage_provider_day_idx` ON `job_usage` (`provider`,`day`);--> statement-breakpoint
ALTER TABLE `job_attempts` ADD `sandbox_class` text;--> statement-breakpoint
ALTER TABLE `job_attempts` ADD `sandbox_cpus` integer;--> statement-breakpoint
ALTER TABLE `job_attempts` ADD `sandbox_memory_mb` integer;--> statement-breakpoint
ALTER TABLE `job_attempts` ADD `sandbox_disk_gb` integer;--> statement-breakpoint
ALTER TABLE `job_attempts` ADD `sandbox_ready_at` integer;