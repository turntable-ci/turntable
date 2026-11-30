CREATE TABLE `job_result_shadow` (
	`id` text PRIMARY KEY NOT NULL,
	`org_id` text NOT NULL,
	`project_id` text NOT NULL,
	`run_id` text NOT NULL,
	`job_id` text NOT NULL,
	`key` text,
	`klass` text NOT NULL,
	`eligible` integer NOT NULL,
	`reason` text,
	`would_hit` integer DEFAULT 0 NOT NULL,
	`source_result_id` text,
	`source_run_id` text,
	`source_job_id` text,
	`uplift` integer DEFAULT 0 NOT NULL,
	`image_identity` text,
	`conclusion` text,
	`duration_ms` integer,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	`finished_at` integer,
	FOREIGN KEY (`org_id`) REFERENCES `orgs`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`project_id`,`org_id`) REFERENCES `projects`(`id`,`org_id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `job_result_shadow_window_idx` ON `job_result_shadow` (`project_id`,`created_at`);--> statement-breakpoint
CREATE UNIQUE INDEX `job_result_shadow_job_unique` ON `job_result_shadow` (`job_id`);--> statement-breakpoint
CREATE TABLE `job_results` (
	`id` text PRIMARY KEY NOT NULL,
	`org_id` text NOT NULL,
	`project_id` text NOT NULL,
	`key` text NOT NULL,
	`key_version` integer NOT NULL,
	`klass` text NOT NULL,
	`event` text NOT NULL,
	`tree` text NOT NULL,
	`conclusion` text DEFAULT 'success' NOT NULL,
	`outputs` text DEFAULT '{}' NOT NULL,
	`artifact_ids` text DEFAULT '[]' NOT NULL,
	`source_run_id` text NOT NULL,
	`source_job_id` text NOT NULL,
	`source_attempt` integer NOT NULL,
	`duration_ms` integer DEFAULT 0 NOT NULL,
	`inputs` text DEFAULT '{}' NOT NULL,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	`expires_at` integer NOT NULL,
	FOREIGN KEY (`org_id`) REFERENCES `orgs`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`project_id`,`org_id`) REFERENCES `projects`(`id`,`org_id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "job_results_conclusion_check" CHECK(conclusion IN ('success'))
);
--> statement-breakpoint
CREATE INDEX `job_results_expires_idx` ON `job_results` (`expires_at`);--> statement-breakpoint
CREATE UNIQUE INDEX `job_results_key_class_unique` ON `job_results` (`project_id`,`key`,`klass`);