ALTER TABLE "sandbox_providers" DROP CONSTRAINT "sandbox_providers_name_unique";--> statement-breakpoint
ALTER TABLE "sandbox_providers" ADD COLUMN "org_id" text;--> statement-breakpoint
ALTER TABLE "sandbox_providers" ADD COLUMN "opt_out" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "sandbox_providers" ADD CONSTRAINT "sandbox_providers_org_id_orgs_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."orgs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "sandbox_providers_instance_name_unique" ON "sandbox_providers" USING btree ("name") WHERE org_id IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "sandbox_providers_org_name_unique" ON "sandbox_providers" USING btree ("org_id","name") WHERE org_id IS NOT NULL;