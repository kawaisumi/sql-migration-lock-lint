-- test: dialect=mysql version=8.0.36
CREATE TABLE `posts` (
	`id` serial AUTO_INCREMENT NOT NULL,
	`title` varchar(256) NOT NULL DEFAULT 'a;b',
	`created_at` timestamp DEFAULT (now()),
	CONSTRAINT `posts_id` PRIMARY KEY(`id`),
	CONSTRAINT `posts_title_unique` UNIQUE(`title`)
);
--> statement-breakpoint
ALTER TABLE `users` ADD `bio` text -- expect: mysql/missing-lock-clause
--> statement-breakpoint
ALTER TABLE `users` DROP COLUMN `bio`, ALGORITHM=INSTANT
