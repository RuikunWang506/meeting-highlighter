ALTER TABLE `flags` ADD `mode` text DEFAULT 'last_30s' NOT NULL;--> statement-breakpoint
ALTER TABLE `flags` ADD `error` text;--> statement-breakpoint
ALTER TABLE `flags` ADD `cost_cents` real;