-- test: dialect=mysql version=8.0.36
-- lock-lint-ignore sql/dml-without-where: covers only the first statement below
DELETE FROM a; DELETE FROM b; -- expect: sql/dml-without-where
