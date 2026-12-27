-- test: dialect=postgres version=15
SET lock_timeout = 0;
SET statement_timeout = '5s';
DROP TABLE old_users; -- expect: pg/missing-lock-timeout, sql/data-loss
