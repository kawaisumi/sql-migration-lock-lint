CREATE TABLE `posts` (
	`id` int PRIMARY KEY,
	`body` text,
	`author` int
);
--> statement-breakpoint
CREATE TABLE `users` (
	`id` int PRIMARY KEY,
	`email` varchar(50),
	`age` int
);
