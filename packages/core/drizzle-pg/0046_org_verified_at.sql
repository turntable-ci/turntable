ALTER TABLE "orgs" ADD COLUMN "verified_at" bigint;--> statement-breakpoint
-- Every org that exists now is verified, so only orgs created after this migration are on the trial caps (#746).
UPDATE "orgs" SET "verified_at" = (extract(epoch from now()) * 1000)::bigint;