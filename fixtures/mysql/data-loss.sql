-- test: dialect=mysql version=8.0.36
DROP TABLE users; -- expect: sql/data-loss(warning)
TRUNCATE users; -- expect: sql/data-loss
DROP DATABASE shop; -- expect: sql/data-loss
ALTER TABLE logs DROP PARTITION p0; -- expect: sql/data-loss
ALTER TABLE logs TRUNCATE PARTITION p0; -- expect: sql/data-loss
ALTER TABLE users DROP COLUMN age, ALGORITHM=INSTANT; -- expect: sql/data-loss
ALTER TABLE users RENAME COLUMN name TO full_name; -- expect: sql/breaking-rename
ALTER TABLE users CHANGE name full_name VARCHAR(20), ALGORITHM=INSTANT; -- expect: sql/breaking-rename
RENAME TABLE users TO people; -- expect: sql/breaking-rename

DROP TEMPORARY TABLE scratch; -- ok: sql/data-loss
RENAME TABLE orders TO orders_old, orders_new TO orders; -- ok: sql/breaking-rename
