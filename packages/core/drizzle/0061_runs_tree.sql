ALTER TABLE `runs` ADD `tree` text;--> statement-breakpoint
CREATE INDEX `runs_tree_idx` ON `runs` (`org_id`,`project_id`,`tree`);