-- test: dialect=postgres version=15
ALTER TABLE users ADD COLUM nickname text; -- expect: PARSE_ERROR
CREATE INDEX CONCURRENTLY ON; -- expect: PARSE_ERROR
SELEC 1; -- expect: PARSE_ERROR
UPDATE users SET plan = 'free'; -- expect: sql/dml-without-where
SELECT (1; -- expect: PARSE_ERROR
