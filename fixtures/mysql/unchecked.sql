-- test: dialect=mysql version=8.0.36
LOCK TABLES users WRITE; -- expect: UNCHECKED_STATEMENT(info)
TRUNCATE TABLE users; -- expect: sql/data-loss
DROP DATABASE app; -- expect: sql/data-loss
CALL migrate(); -- expect: UNCHECKED_STATEMENT
UNLOCK TABLES;
CREATE DATABASE app;
CREATE VIEW v AS SELECT 1;
DROP VIEW v;
GRANT SELECT ON app.* TO 'app'@'%';
ANALYZE TABLE users;
RENAME TABLE users TO people; -- expect: sql/breaking-rename
START TRANSACTION;
COMMIT;
