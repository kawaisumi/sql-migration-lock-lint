-- test: dialect=mysql version=8.0.30
-- The same statements as in add-column-8.0.28.sql, with a different verdict.
ALTER TABLE users ADD COLUMN nickname VARCHAR(50) AFTER email; -- expect: mysql/missing-lock-clause(info)
ALTER TABLE users ADD tenant_id INT FIRST, ALGORITHM=INSTANT; -- ok: mysql/add-column-position-lock
ALTER TABLE users DROP COLUMN legacy; -- expect: mysql/missing-lock-clause(info), sql/data-loss
ALTER TABLE users DROP legacy, ALGORITHM=INSTANT; -- expect: sql/data-loss
ALTER TABLE users DROP COLUMN old_flag, ALGORITHM=INPLACE, LOCK=NONE; -- expect: sql/data-loss
CREATE TABLE fresh (id INT, a INT, b INT);
ALTER TABLE fresh DROP COLUMN a; -- ok: mysql/drop-column-rebuild
