ALTER TABLE "project_repos" ADD COLUMN "repo_public" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "public_runs" integer DEFAULT 0 NOT NULL;