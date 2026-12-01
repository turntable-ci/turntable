CREATE TABLE `approval_gates` (
	`org_id` text NOT NULL,
	`project_id` text NOT NULL,
	`name` text NOT NULL,
	`on_unapproved` text DEFAULT 'wait' NOT NULL,
	`min_role` text DEFAULT 'admin' NOT NULL,
	`updated_by` text NOT NULL,
	`updated_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	PRIMARY KEY(`org_id`, `project_id`, `name`),
	FOREIGN KEY (`project_id`,`org_id`) REFERENCES `projects`(`id`,`org_id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "approval_gates_on_unapproved_check" CHECK(on_unapproved IN ('wait', 'fail'))
);
--> statement-breakpoint
CREATE TABLE `gate_approvals` (
	`id` text PRIMARY KEY NOT NULL,
	`org_id` text NOT NULL,
	`project_id` text NOT NULL,
	`gate` text NOT NULL,
	`sha` text NOT NULL,
	`approved_by` text NOT NULL,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	`revoked_at` integer,
	`revoked_by` text,
	FOREIGN KEY (`project_id`,`org_id`) REFERENCES `projects`(`id`,`org_id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `gate_approvals_lookup_idx` ON `gate_approvals` (`org_id`,`project_id`,`gate`,`sha`);