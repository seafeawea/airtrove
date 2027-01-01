CREATE TABLE `registration_codes` (
	`id` text PRIMARY KEY NOT NULL,
	`digest` text NOT NULL,
	`hint` text NOT NULL,
	`expires_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `registration_codes_digest_unique` ON `registration_codes` (`digest`) WHERE deleted_at IS NULL;
