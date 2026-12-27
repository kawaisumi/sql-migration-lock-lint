-- test: dialect=mysql version=8.0.36
DELETE FROM users WHERE id = id; -- expect: sql/dml-without-where
DELETE FROM users WHERE id = 5 OR 1 = 1; -- expect: sql/dml-without-where
DELETE FROM users WHERE id = 5 OR true; -- expect: sql/dml-without-where
DELETE FROM users WHERE id = 5 AND 1 = 1; -- ok: sql/dml-without-where
DELETE FROM users WHERE id = parent_id; -- ok: sql/dml-without-where
