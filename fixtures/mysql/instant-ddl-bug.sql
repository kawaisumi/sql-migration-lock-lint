-- test: dialect=mysql version=8.0.29
ALTER TABLE users ADD COLUMN a INT; -- expect: mysql/instant-ddl-bug(error)
ALTER TABLE users ADD COLUMN a INT AFTER b, ALGORITHM=INSTANT; -- expect: mysql/instant-ddl-bug
ALTER TABLE users DROP COLUMN a; -- expect: mysql/instant-ddl-bug
ALTER TABLE users ADD COLUMN a INT, ALGORITHM=INPLACE, LOCK=NONE; -- ok: mysql/instant-ddl-bug
ALTER TABLE users RENAME COLUMN a TO b, ALGORITHM=INSTANT; -- ok: mysql/instant-ddl-bug
