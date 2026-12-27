ALTER TABLE `users` MODIFY COLUMN `email` varchar(100) NOT NULL;--> statement-breakpoint
ALTER TABLE `users` MODIFY COLUMN `age` varchar(10);--> statement-breakpoint
ALTER TABLE `posts` ADD `n` int DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE `posts` ADD CONSTRAINT `posts_author_users_id_fk` FOREIGN KEY (`author`) REFERENCES `users`(`id`) ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX `e` ON `users` (`email`);