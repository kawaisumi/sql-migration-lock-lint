-- test: dialect=postgres version=15
SET lock_timeout = '0.1ms';
ALTER TABLE users ADD COLUMN a int; -- expect: pg/missing-lock-timeout(warning)
