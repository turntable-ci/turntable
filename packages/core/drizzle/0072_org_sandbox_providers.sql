DROP INDEX `sandbox_providers_name_unique`;--> statement-breakpoint
ALTER TABLE `sandbox_providers` ADD `org_id` text REFERENCES orgs(id);--> statement-breakpoint
ALTER TABLE `sandbox_providers` ADD `opt_out` integer DEFAULT false NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `sandbox_providers_instance_name_unique` ON `sandbox_providers` (`name`) WHERE org_id IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `sandbox_providers_org_name_unique` ON `sandbox_providers` (`org_id`,`name`) WHERE org_id IS NOT NULL;