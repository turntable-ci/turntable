CREATE TABLE `feedback` (
	`id` text PRIMARY KEY NOT NULL,
	`org_id` text NOT NULL,
	`project_id` text,
	`principal_kind` text NOT NULL,
	`principal_id` text NOT NULL,
	`kind` text NOT NULL,
	`text` text NOT NULL,
	`run_id` text,
	`job_id` text,
	`status` text DEFAULT 'new' NOT NULL,
	`triage_note` text,
	`triaged_by` text,
	`triaged_at` integer,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	FOREIGN KEY (`org_id`) REFERENCES `orgs`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "feedback_kind_check" CHECK(kind IN ('bug', 'friction', 'idea', 'praise', 'other')),
	CONSTRAINT "feedback_status_check" CHECK(status IN ('new', 'triaged', 'dismissed'))
);
--> statement-breakpoint
CREATE INDEX `feedback_status_idx` ON `feedback` (`status`,`created_at`);--> statement-breakpoint
CREATE INDEX `feedback_org_idx` ON `feedback` (`org_id`,`created_at`);