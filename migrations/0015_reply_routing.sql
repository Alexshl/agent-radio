CREATE TABLE `route_log` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`reply_id` text,
	`text` text NOT NULL,
	`candidates` text NOT NULL,
	`target` text,
	`confidence` real DEFAULT 0 NOT NULL,
	`method` text NOT NULL,
	`corrected_to` text,
	`created_at` text NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`reply_id`) REFERENCES `replies`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `route_log_user` ON `route_log` (`user_id`,`created_at`);--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_replies` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`message_id` text,
	`claude_session` text,
	`text` text,
	`audio_path` text,
	`status` text NOT NULL,
	`route_method` text,
	`route_confidence` real,
	`route_reason` text,
	`route_target` text,
	`error` text,
	`created_at` text NOT NULL,
	`delivered_at` text,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`message_id`) REFERENCES `messages`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
INSERT INTO `__new_replies`("id", "user_id", "message_id", "claude_session", "text", "audio_path", "status", "error", "created_at", "delivered_at") SELECT "id", "user_id", "message_id", "claude_session", "text", "audio_path", "status", "error", "created_at", "delivered_at" FROM `replies`;--> statement-breakpoint
DROP TABLE `replies`;--> statement-breakpoint
ALTER TABLE `__new_replies` RENAME TO `replies`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `replies_session_status` ON `replies` (`claude_session`,`status`);