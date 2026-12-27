CREATE TABLE "posts" (
	"id" serial PRIMARY KEY NOT NULL,
	"body" text,
	"author" integer
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" serial PRIMARY KEY NOT NULL,
	"email" varchar(50),
	"age" integer
);
