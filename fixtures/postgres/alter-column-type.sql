-- test: dialect=postgres version=15
SET lock_timeout = '5s';
ALTER TABLE orders ALTER COLUMN id TYPE bigint; -- expect: pg/alter-column-type-rewrite
ALTER TABLE orders ALTER COLUMN note TYPE varchar(20) USING note::varchar(20); -- expect: pg/alter-column-type-rewrite
CREATE TABLE IF NOT EXISTS items (code varchar(50), price numeric(10,2), qty int);
ALTER TABLE items ALTER COLUMN code TYPE varchar(100); -- ok: pg/alter-column-type-rewrite
ALTER TABLE items ALTER COLUMN code TYPE text; -- ok: pg/alter-column-type-rewrite
ALTER TABLE items ALTER COLUMN price TYPE numeric(12,2); -- ok: pg/alter-column-type-rewrite
ALTER TABLE items ALTER COLUMN price TYPE numeric(12,4); -- expect: pg/alter-column-type-rewrite
ALTER TABLE items ALTER COLUMN qty TYPE text; -- expect: pg/alter-column-type-rewrite
ALTER TABLE orders ALTER COLUMN id SET DEFAULT 1; -- ok: pg/alter-column-type-rewrite
