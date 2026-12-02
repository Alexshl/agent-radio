CREATE TABLE `replies` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`message_id` text NOT NULL,
	`claude_session` text NOT NULL,
	`text` text,
	`audio_path` text,
	`status` text NOT NULL,
	`error` text,
	`created_at` text NOT NULL,
	`delivered_at` text,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`message_id`) REFERENCES `messages`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `replies_session_status` ON `replies` (`claude_session`,`status`);--> statement-breakpoint
ALTER TABLE `messages` ADD `claude_session` text;