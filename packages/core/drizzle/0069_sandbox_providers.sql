CREATE TABLE `sandbox_providers` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`kind` text NOT NULL,
	`auth_method` text,
	`config` text DEFAULT '{}' NOT NULL,
	`credential_ref` text,
	`classes` text DEFAULT '{}' NOT NULL,
	`limits` text DEFAULT '{}' NOT NULL,
	`available_to` text DEFAULT 'none' NOT NULL,
	`state` text DEFAULT 'active' NOT NULL,
	`locked` integer DEFAULT false NOT NULL,
	`created_by` text NOT NULL,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	CONSTRAINT "sandbox_providers_state_check" CHECK(state IN ('active', 'draining', 'disabled'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `sandbox_providers_name_unique` ON `sandbox_providers` (`name`);--> statement-breakpoint
ALTER TABLE `job_attempts` ADD `provider_kind` text;