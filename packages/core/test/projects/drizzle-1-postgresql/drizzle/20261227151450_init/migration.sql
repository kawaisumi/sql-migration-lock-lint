CREATE TABLE "posts" (
	"id" serial PRIMARY KEY,
	"body" text,
	"author" integer
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" serial PRIMARY KEY,
	"email" varchar(50),
	"age" integer
);
