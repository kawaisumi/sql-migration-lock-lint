-- test: dialect=mysql version=8.0.28
-- This server skips the content, so there is no WHERE.
DELETE FROM users /*!99999 WHERE id = 1 */; -- expect: sql/dml-without-where
DELETE FROM users /*!80400 WHERE id = 1 */; -- expect: sql/dml-without-where
DELETE FROM users /*!80028 WHERE id = 1 */; -- ok: sql/dml-without-where
DELETE FROM users /*!99999 /* nested */ WHERE id = 1 */; -- expect: sql/dml-without-where
