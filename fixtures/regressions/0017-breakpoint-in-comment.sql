-- test: dialect=postgres version=16 runner=drizzle
-- Drizzle runs what follows the marker, wherever the marker stands.
CREATE TABLE k (x int);--> statement-breakpoint DROP TABLE users; -- expect: sql/data-loss, pg/missing-lock-timeout
SELECT 1; -- x --> statement-breakpoint DROP TABLE orders; -- expect: sql/data-loss
SELECT 1;--> statement-breakpoint
SELECT 2;
