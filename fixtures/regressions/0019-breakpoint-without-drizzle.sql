-- test: dialect=postgres version=16 runner=prisma
-- For Prisma the marker is a part of the comment, so the comment ends with the line.
-- note --> statement-breakpoint /*
DROP TABLE users; -- expect: sql/data-loss, pg/missing-lock-timeout
-- */
--> statement-breakpoint SELECT $x$
DROP TABLE orders; -- expect: sql/data-loss
-- $x$
