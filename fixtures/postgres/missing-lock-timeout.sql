-- test: dialect=postgres version=15
CREATE TABLE fresh (id int);
ALTER TABLE fresh ADD COLUMN a int; -- ok: pg/missing-lock-timeout
ALTER TABLE users VALIDATE CONSTRAINT c; -- ok: pg/missing-lock-timeout
ALTER TABLE users ADD COLUMN nickname text; -- expect: pg/missing-lock-timeout
ALTER TABLE users ADD COLUMN second text;
SET lock_timeout = '5s';
ALTER TABLE users ADD COLUMN third text; -- ok: pg/missing-lock-timeout
