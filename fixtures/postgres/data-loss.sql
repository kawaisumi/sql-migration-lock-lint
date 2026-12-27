-- test: dialect=postgres version=15
SET lock_timeout = '5s';
DROP TABLE a, b; -- expect: sql/data-loss(warning)
ALTER TABLE users DROP COLUMN age; -- expect: sql/data-loss
TRUNCATE users; -- expect: sql/data-loss
DROP SCHEMA app CASCADE; -- expect: sql/data-loss
ALTER TABLE users RENAME COLUMN name TO full_name; -- expect: sql/breaking-rename(warning)
ALTER TABLE users RENAME TO people; -- expect: sql/breaking-rename

CREATE TEMP TABLE scratch (id int);
DROP TABLE scratch; -- ok: sql/data-loss
CREATE TABLE fresh (id int, a int);
ALTER TABLE fresh DROP COLUMN a; -- ok: sql/data-loss
ALTER TABLE fresh RENAME COLUMN id TO key; -- ok: sql/breaking-rename
TRUNCATE fresh; -- ok: sql/data-loss
ALTER TABLE orders ADD COLUMN tmp int;
ALTER TABLE orders DROP COLUMN tmp; -- ok: sql/data-loss
BEGIN;
ALTER TABLE orders RENAME TO orders_old; -- ok: sql/breaking-rename
ALTER TABLE orders_new RENAME TO orders; -- ok: sql/breaking-rename
COMMIT;
