-- test: dialect=postgres version=15
BEGIN;
SET LOCAL lock_timeout = '2s';
ALTER TABLE users ADD COLUMN a int; -- ok: pg/missing-lock-timeout
COMMIT;
ALTER TABLE users RENAME COLUMN a TO b; -- expect: pg/missing-lock-timeout
