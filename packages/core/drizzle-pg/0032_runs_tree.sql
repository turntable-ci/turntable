ALTER TABLE "runs" ADD COLUMN "tree" text;--> statement-breakpoint
CREATE INDEX "runs_tree_idx" ON "runs" USING btree ("org_id","project_id","tree");