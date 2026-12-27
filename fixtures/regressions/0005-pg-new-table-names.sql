-- test: dialect=postgres version=15
-- A temporary table, another schema or a DO block does not make the real table new.
SET lock_timeout = '5s';
CREATE TEMP TABLE users (id int);
ALTER TABLE public.users ALTER COLUMN id TYPE bigint; -- expect: pg/alter-column-type-rewrite(error)
ALTER TABLE users ALTER COLUMN id TYPE bigint; -- ok: pg/alter-column-type-rewrite
SET search_path = scratch;
CREATE TABLE orders (id int);
ALTER TABLE orders ALTER COLUMN id TYPE bigint;
SET search_path = public;
ALTER TABLE orders ALTER COLUMN id TYPE bigint; -- expect: pg/alter-column-type-rewrite(error)
DO $$ BEGIN CREATE TABLE plans (id int); EXCEPTION WHEN duplicate_table THEN NULL; END $$;
ALTER TABLE plans ALTER COLUMN id TYPE bigint; -- expect: pg/alter-column-type-rewrite(warning)
BEGIN;
CREATE TABLE items (id int);
ROLLBACK;
ALTER TABLE items ALTER COLUMN id TYPE bigint; -- expect: pg/alter-column-type-rewrite(error)
