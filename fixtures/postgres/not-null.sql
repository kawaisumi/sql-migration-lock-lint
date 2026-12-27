-- test: dialect=postgres version=15
SET lock_timeout = '5s';
ALTER TABLE users ALTER COLUMN email SET NOT NULL; -- expect: pg/not-null-without-not-valid
ALTER TABLE users
  ADD COLUMN x int,
  ALTER COLUMN phone SET NOT NULL; -- expect: pg/not-null-without-not-valid
ALTER TABLE users ADD CONSTRAINT city_nn CHECK (city IS NOT NULL) NOT VALID;
ALTER TABLE users ALTER COLUMN city SET NOT NULL; -- expect: pg/not-null-without-not-valid
ALTER TABLE users VALIDATE CONSTRAINT city_nn; -- expect: pg/long-lock-in-transaction(info)
ALTER TABLE users ALTER COLUMN city SET NOT NULL; -- ok: pg/not-null-without-not-valid
ALTER TABLE users ALTER COLUMN city DROP NOT NULL; -- ok: pg/not-null-without-not-valid
ALTER TABLE users DROP CONSTRAINT city_nn;
ALTER TABLE users ALTER COLUMN city SET NOT NULL; -- expect: pg/not-null-without-not-valid
CREATE TABLE fresh (id int, a int);
ALTER TABLE fresh ALTER COLUMN a SET NOT NULL; -- ok: pg/not-null-without-not-valid
