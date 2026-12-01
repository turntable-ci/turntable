ALTER TABLE `project_repos` ADD `repo_public` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `projects` ADD `public_runs` integer DEFAULT 0 NOT NULL;