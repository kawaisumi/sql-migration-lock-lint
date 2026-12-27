-- test: dialect=mysql version=8.0.28
ALTER TABLE users ADD COLUMN nickname VARCHAR(50) AFTER email; -- expect: mysql/add-column-position-lock(warning)
ALTER TABLE users ADD tenant_id INT FIRST, ALGORITHM=INSTANT; -- expect: mysql/add-column-position-lock(error)
ALTER TABLE users ADD COLUMN nickname VARCHAR(50), ALGORITHM=INSTANT; -- ok: mysql/add-column-position-lock
ALTER TABLE users ADD COLUMN nickname VARCHAR(50) AFTER email, ALGORITHM=INPLACE, LOCK=NONE; -- ok: mysql/add-column-position-lock
ALTER TABLE users DROP COLUMN legacy; -- expect: mysql/drop-column-rebuild(warning), sql/data-loss(warning)
ALTER TABLE users DROP legacy, ALGORITHM=INSTANT; -- expect: mysql/drop-column-rebuild(error), sql/data-loss
ALTER TABLE users DROP COLUMN legacy, ALGORITHM=INPLACE, LOCK=NONE; -- expect: sql/data-loss
ALTER TABLE users DROP INDEX idx_legacy; -- ok: mysql/drop-column-rebuild
CREATE TABLE fresh (id INT, a INT, b INT);
ALTER TABLE fresh DROP COLUMN a; -- ok: mysql/drop-column-rebuild
