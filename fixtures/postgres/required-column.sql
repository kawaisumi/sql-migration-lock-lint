-- test: dialect=postgres version=16
SET lock_timeout = '5s';
ALTER TABLE users ADD COLUMN "updatedAt" timestamp(3) NOT NULL; -- expect: sql/required-column-without-default(error)
ALTER TABLE users ADD COLUMN a int NOT NULL DEFAULT NULL; -- expect: sql/required-column-without-default
ALTER TABLE users ADD COLUMN a int NOT NULL DEFAULT NULL::int; -- expect: sql/required-column-without-default
ALTER TABLE users ADD COLUMN IF NOT EXISTS a int NOT NULL; -- expect: sql/required-column-without-default
ALTER TABLE users ADD COLUMN a int NOT NULL DEFAULT 1; -- ok: sql/required-column-without-default
ALTER TABLE users ADD COLUMN a int; -- ok: sql/required-column-without-default
ALTER TABLE users ADD COLUMN a int DEFAULT NULL; -- ok: sql/required-column-without-default
CREATE TABLE fresh (id int PRIMARY KEY);
ALTER TABLE fresh ADD COLUMN a int NOT NULL; -- ok: sql/required-column-without-default
