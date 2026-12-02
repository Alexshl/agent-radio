ALTER TABLE `stations` ADD `music_on` integer DEFAULT true NOT NULL;--> statement-breakpoint
UPDATE `stations` SET `music_on` = 0 WHERE json_extract(`source`, '$.type') = 'silence';
