ALTER TABLE `orgs` ADD `verified_at` integer;--> statement-breakpoint
-- Every org that exists now is verified, so only orgs created after this migration are on the trial caps (#746).
UPDATE `orgs` SET `verified_at` = CAST(unixepoch() * 1000 AS integer);