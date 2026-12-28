-- test: dialect=mysql version=8.0.36 runner=drizzle
SELECT 1; # x --> statement-breakpoint DROP TABLE users; -- expect: sql/data-loss
SELECT 1; -- x --> statement-breakpoint DROP TABLE orders; -- expect: sql/data-loss
