ALTER TABLE `notify_tasks` ADD `context_id` text DEFAULT '' NOT NULL;--> statement-breakpoint
CREATE INDEX `idx_notify_tasks_context` ON `notify_tasks` (`context_id`);--> statement-breakpoint
CREATE INDEX `idx_notify_tasks_state` ON `notify_tasks` (`state`);