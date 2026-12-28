-- test: dialect=postgres version=16
-- Nobody knows the tool, so a line that two tools read differently is an error.
SELECT 1;
-- note --> statement-breakpoint /* -- expect: PARSE_ERROR
DROP TABLE users; -- expect: sql/data-loss, pg/missing-lock-timeout
-- */
SELECT 2 --> statement-breakpoint -- expect: PARSE_ERROR
;
SELECT 3; --> statement-breakpoint
SELECT 4;
