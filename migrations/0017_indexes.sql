CREATE INDEX `messages_status` ON `messages` (`status`);--> statement-breakpoint
CREATE INDEX `playlist_tracks_track` ON `playlist_tracks` (`track_id`);--> statement-breakpoint
CREATE INDEX `replies_message` ON `replies` (`message_id`);--> statement-breakpoint
CREATE INDEX `route_log_reply` ON `route_log` (`reply_id`);