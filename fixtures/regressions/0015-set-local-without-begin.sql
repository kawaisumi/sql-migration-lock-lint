-- test: dialect=postgres version=15
-- Works only when the migration tool opens a transaction, which the file cannot show.
SET LOCAL lock_timeout = '5s';
ALTER TABLE users ADD COLUMN a int; -- expect: pg/missing-lock-timeout(info)
