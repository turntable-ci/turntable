CREATE TABLE `test_shard_plans` (
	`id` text PRIMARY KEY NOT NULL,
	`org_id` text NOT NULL,
	`project_id` text NOT NULL,
	`workflow` text NOT NULL,
	`job` text NOT NULL,
	`sha` text NOT NULL,
	`total` integer NOT NULL,
	`files_hash` text NOT NULL,
	`assignment` text NOT NULL,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	FOREIGN KEY (`project_id`,`org_id`) REFERENCES `projects`(`id`,`org_id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `test_shard_plans_age_idx` ON `test_shard_plans` (`org_id`,`project_id`,`created_at`);--> statement-breakpoint
CREATE UNIQUE INDEX `test_shard_plans_key_unique` ON `test_shard_plans` (`org_id`,`project_id`,`workflow`,`job`,`sha`,`total`);--> statement-breakpoint
CREATE TABLE `test_timings` (
	`id` text PRIMARY KEY NOT NULL,
	`org_id` text NOT NULL,
	`project_id` text NOT NULL,
	`workflow` text NOT NULL,
	`job` text NOT NULL,
	`file` text NOT NULL,
	`batch_id` text NOT NULL,
	`duration_ms` integer NOT NULL,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	FOREIGN KEY (`project_id`,`org_id`) REFERENCES `projects`(`id`,`org_id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `test_timings_lookup_idx` ON `test_timings` (`org_id`,`project_id`,`workflow`,`job`,`created_at`);--> statement-breakpoint
CREATE UNIQUE INDEX `test_timings_batch_file_unique` ON `test_timings` (`org_id`,`project_id`,`batch_id`,`file`);