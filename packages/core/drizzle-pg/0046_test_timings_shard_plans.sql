CREATE TABLE "test_shard_plans" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"project_id" text NOT NULL,
	"workflow" text NOT NULL,
	"job" text NOT NULL,
	"sha" text NOT NULL,
	"total" bigint NOT NULL,
	"files_hash" text NOT NULL,
	"assignment" text NOT NULL,
	"created_at" bigint DEFAULT ((extract(epoch from now()) * 1000)::bigint) NOT NULL,
	CONSTRAINT "test_shard_plans_key_unique" UNIQUE("org_id","project_id","workflow","job","sha","total")
);
--> statement-breakpoint
CREATE TABLE "test_timings" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"project_id" text NOT NULL,
	"workflow" text NOT NULL,
	"job" text NOT NULL,
	"file" text NOT NULL,
	"batch_id" text NOT NULL,
	"duration_ms" bigint NOT NULL,
	"created_at" bigint DEFAULT ((extract(epoch from now()) * 1000)::bigint) NOT NULL,
	CONSTRAINT "test_timings_batch_file_unique" UNIQUE("org_id","project_id","batch_id","file")
);
--> statement-breakpoint
ALTER TABLE "test_shard_plans" ADD CONSTRAINT "test_shard_plans_project_id_org_id_projects_id_org_id_fk" FOREIGN KEY ("project_id","org_id") REFERENCES "public"."projects"("id","org_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "test_timings" ADD CONSTRAINT "test_timings_project_id_org_id_projects_id_org_id_fk" FOREIGN KEY ("project_id","org_id") REFERENCES "public"."projects"("id","org_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "test_shard_plans_age_idx" ON "test_shard_plans" USING btree ("org_id","project_id","created_at");--> statement-breakpoint
CREATE INDEX "test_timings_lookup_idx" ON "test_timings" USING btree ("org_id","project_id","workflow","job","created_at");