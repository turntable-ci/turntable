CREATE TABLE "job_result_shadow" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"project_id" text NOT NULL,
	"run_id" text NOT NULL,
	"job_id" text NOT NULL,
	"key" text,
	"klass" text NOT NULL,
	"eligible" integer NOT NULL,
	"reason" text,
	"would_hit" integer DEFAULT 0 NOT NULL,
	"source_result_id" text,
	"source_run_id" text,
	"source_job_id" text,
	"uplift" integer DEFAULT 0 NOT NULL,
	"image_identity" text,
	"conclusion" text,
	"duration_ms" bigint,
	"created_at" bigint DEFAULT ((extract(epoch from now()) * 1000)::bigint) NOT NULL,
	"finished_at" bigint,
	CONSTRAINT "job_result_shadow_job_unique" UNIQUE("job_id")
);
--> statement-breakpoint
CREATE TABLE "job_results" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"project_id" text NOT NULL,
	"key" text NOT NULL,
	"key_version" integer NOT NULL,
	"klass" text NOT NULL,
	"event" text NOT NULL,
	"tree" text NOT NULL,
	"conclusion" text DEFAULT 'success' NOT NULL,
	"outputs" text DEFAULT '{}' NOT NULL,
	"artifact_ids" text DEFAULT '[]' NOT NULL,
	"source_run_id" text NOT NULL,
	"source_job_id" text NOT NULL,
	"source_attempt" integer NOT NULL,
	"duration_ms" bigint DEFAULT 0 NOT NULL,
	"inputs" text DEFAULT '{}' NOT NULL,
	"created_at" bigint DEFAULT ((extract(epoch from now()) * 1000)::bigint) NOT NULL,
	"expires_at" bigint NOT NULL,
	CONSTRAINT "job_results_key_class_unique" UNIQUE("project_id","key","klass"),
	CONSTRAINT "job_results_conclusion_check" CHECK (conclusion IN ('success'))
);
--> statement-breakpoint
ALTER TABLE "job_result_shadow" ADD CONSTRAINT "job_result_shadow_org_id_orgs_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."orgs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_result_shadow" ADD CONSTRAINT "job_result_shadow_project_id_org_id_projects_id_org_id_fk" FOREIGN KEY ("project_id","org_id") REFERENCES "public"."projects"("id","org_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_results" ADD CONSTRAINT "job_results_org_id_orgs_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."orgs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "job_results" ADD CONSTRAINT "job_results_project_id_org_id_projects_id_org_id_fk" FOREIGN KEY ("project_id","org_id") REFERENCES "public"."projects"("id","org_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "job_result_shadow_window_idx" ON "job_result_shadow" USING btree ("project_id","created_at");--> statement-breakpoint
CREATE INDEX "job_results_expires_idx" ON "job_results" USING btree ("expires_at");