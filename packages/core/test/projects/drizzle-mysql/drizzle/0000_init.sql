CREATE TABLE `posts` (
	`id` int NOT NULL,
	`body` text,
	`author` int,
	CONSTRAINT `posts_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE TABLE `users` (
	`id` int NOT NULL,
	`email` varchar(50),
	`age` int,
	CONSTRAINT `users_id` PRIMARY KEY(`id`)
);
