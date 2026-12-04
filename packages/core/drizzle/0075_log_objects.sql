CREATE TABLE `log_objects` (
	`org_id` text NOT NULL,
	`project_id` text NOT NULL,
	`attempt_id` text PRIMARY KEY NOT NULL,
	`object_key` text NOT NULL,
	`chunks` integer NOT NULL,
	`size` integer NOT NULL,
	`stored_bytes` integer NOT NULL,
	`object_bytes` integer NOT NULL,
	`sha256` text NOT NULL,
	`members` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`attempt_id`,`org_id`,`project_id`) REFERENCES `job_attempts`(`id`,`org_id`,`project_id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `log_objects_org_idx` ON `log_objects` (`org_id`,`project_id`);--> statement-breakpoint
CREATE INDEX `log_objects_created_idx` ON `log_objects` (`created_at`);