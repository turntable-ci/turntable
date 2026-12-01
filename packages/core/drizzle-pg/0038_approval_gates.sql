CREATE TABLE "approval_gates" (
	"org_id" text NOT NULL,
	"project_id" text NOT NULL,
	"name" text NOT NULL,
	"on_unapproved" text DEFAULT 'wait' NOT NULL,
	"min_role" text DEFAULT 'admin' NOT NULL,
	"updated_by" text NOT NULL,
	"updated_at" bigint DEFAULT ((extract(epoch from now()) * 1000)::bigint) NOT NULL,
	CONSTRAINT "approval_gates_org_id_project_id_name_pk" PRIMARY KEY("org_id","project_id","name"),
	CONSTRAINT "approval_gates_on_unapproved_check" CHECK (on_unapproved IN ('wait', 'fail'))
);
--> statement-breakpoint
CREATE TABLE "gate_approvals" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"project_id" text NOT NULL,
	"gate" text NOT NULL,
	"sha" text NOT NULL,
	"approved_by" text NOT NULL,
	"created_at" bigint DEFAULT ((extract(epoch from now()) * 1000)::bigint) NOT NULL,
	"revoked_at" bigint,
	"revoked_by" text
);
--> statement-breakpoint
ALTER TABLE "approval_gates" ADD CONSTRAINT "approval_gates_project_id_org_id_projects_id_org_id_fk" FOREIGN KEY ("project_id","org_id") REFERENCES "public"."projects"("id","org_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gate_approvals" ADD CONSTRAINT "gate_approvals_project_id_org_id_projects_id_org_id_fk" FOREIGN KEY ("project_id","org_id") REFERENCES "public"."projects"("id","org_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "gate_approvals_lookup_idx" ON "gate_approvals" USING btree ("org_id","project_id","gate","sha");