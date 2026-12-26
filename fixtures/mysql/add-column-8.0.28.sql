-- test: dialect=mysql version=8.0.28
ALTER TABLE users ADD COLUMN nickname VARCHAR(50) AFTER email; -- expect: mysql/add-column-position-lock, mysql/missing-lock-clause
ALTER TABLE users ADD tenant_id INT FIRST, ALGORITHM=INSTANT; -- expect: mysql/add-column-position-lock
ALTER TABLE users ADD COLUMN nickname VARCHAR(50), ALGORITHM=INSTANT; -- ok: mysql/add-column-position-lock
ALTER TABLE users ADD COLUMN nickname VARCHAR(50) AFTER email, ALGORITHM=INPLACE, LOCK=NONE; -- ok: mysql/add-column-position-lock
ALTER TABLE users DROP COLUMN legacy; -- expect: mysql/drop-column-rebuild, mysql/missing-lock-clause
ALTER TABLE users DROP legacy, ALGORITHM=INSTANT; -- expect: mysql/drop-column-rebuild
ALTER TABLE users DROP COLUMN legacy, ALGORITHM=INPLACE, LOCK=NONE; -- ok: mysql/drop-column-rebuild
ALTER TABLE users DROP INDEX idx_legacy; -- ok: mysql/drop-column-rebuild
