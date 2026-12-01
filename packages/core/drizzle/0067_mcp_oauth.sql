CREATE TABLE `oauth_clients` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`redirect_uris` text NOT NULL,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL
);
--> statement-breakpoint
CREATE TABLE `oauth_codes` (
	`id` text PRIMARY KEY NOT NULL,
	`org_id` text NOT NULL,
	`project_id` text,
	`client_id` text NOT NULL,
	`user_id` text NOT NULL,
	`role` text NOT NULL,
	`redirect_uri` text NOT NULL,
	`code_challenge` text NOT NULL,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	`expires_at` integer NOT NULL,
	`used_at` integer,
	FOREIGN KEY (`org_id`) REFERENCES `orgs`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`client_id`) REFERENCES `oauth_clients`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`project_id`,`org_id`) REFERENCES `projects`(`id`,`org_id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "oauth_codes_role_check" CHECK(role IN ('reader', 'operator', 'release_operator'))
);
--> statement-breakpoint
CREATE TABLE `oauth_grant_tokens` (
	`token_id` text PRIMARY KEY NOT NULL,
	`grant_id` text NOT NULL,
	`org_id` text NOT NULL,
	FOREIGN KEY (`grant_id`) REFERENCES `oauth_grants`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`org_id`) REFERENCES `orgs`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `oauth_grant_tokens_grant_idx` ON `oauth_grant_tokens` (`grant_id`);--> statement-breakpoint
CREATE TABLE `oauth_grants` (
	`id` text PRIMARY KEY NOT NULL,
	`org_id` text NOT NULL,
	`client_id` text NOT NULL,
	`user_id` text NOT NULL,
	`role` text NOT NULL,
	`code_id` text NOT NULL,
	`token_id` text NOT NULL,
	`refresh_hash` text NOT NULL,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	`expires_at` integer NOT NULL,
	`revoked_at` integer,
	FOREIGN KEY (`org_id`) REFERENCES `orgs`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`client_id`) REFERENCES `oauth_clients`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "oauth_grants_role_check" CHECK(role IN ('reader', 'operator', 'release_operator'))
);
--> statement-breakpoint
CREATE INDEX `oauth_grants_org_idx` ON `oauth_grants` (`org_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `oauth_grants_refresh_unique` ON `oauth_grants` (`refresh_hash`);--> statement-breakpoint
CREATE UNIQUE INDEX `oauth_grants_code_unique` ON `oauth_grants` (`code_id`);--> statement-breakpoint
CREATE TABLE `oauth_spent_refresh` (
	`hash` text PRIMARY KEY NOT NULL,
	`grant_id` text NOT NULL,
	`org_id` text NOT NULL,
	FOREIGN KEY (`grant_id`) REFERENCES `oauth_grants`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`org_id`) REFERENCES `orgs`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `oauth_spent_refresh_grant_idx` ON `oauth_spent_refresh` (`grant_id`);--> statement-breakpoint
ALTER TABLE `attempt_steps` ADD `retries` integer DEFAULT 0 NOT NULL;