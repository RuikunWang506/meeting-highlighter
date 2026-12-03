CREATE TABLE `flags` (
	`id` text PRIMARY KEY NOT NULL,
	`meeting_id` text NOT NULL,
	`utterance_ids` text DEFAULT '[]' NOT NULL,
	`window_start_sec` real,
	`window_end_sec` real,
	`created_by` text NOT NULL,
	`kind` text NOT NULL,
	`note` text,
	`status` text DEFAULT 'queued' NOT NULL,
	`result` text,
	`model` text,
	`tokens_in` integer,
	`tokens_out` integer,
	`cached_tokens` integer,
	`latency_first_token_ms` integer,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`meeting_id`) REFERENCES `meetings`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `flags_meeting_created_idx` ON `flags` (`meeting_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `flags_status_idx` ON `flags` (`status`);--> statement-breakpoint
CREATE TABLE `meetings` (
	`id` text PRIMARY KEY NOT NULL,
	`title` text,
	`status` text DEFAULT 'created' NOT NULL,
	`panel_token` text NOT NULL,
	`share_url` text,
	`project_context` text,
	`running_summary` text,
	`spend_cents` real DEFAULT 0 NOT NULL,
	`spend_cap_cents` integer DEFAULT 500 NOT NULL,
	`started_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`ended_at` integer
);
--> statement-breakpoint
CREATE TABLE `utterances` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`meeting_id` text NOT NULL,
	`source` text NOT NULL,
	`source_key` text NOT NULL,
	`speaker` text NOT NULL,
	`text` text NOT NULL,
	`start_sec` real NOT NULL,
	`end_sec` real NOT NULL,
	FOREIGN KEY (`meeting_id`) REFERENCES `meetings`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `utterances_meeting_source_key_idx` ON `utterances` (`meeting_id`,`source_key`);--> statement-breakpoint
CREATE INDEX `utterances_meeting_time_idx` ON `utterances` (`meeting_id`,`start_sec`);