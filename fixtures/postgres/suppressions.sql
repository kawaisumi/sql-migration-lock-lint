-- test: dialect=postgres version=15
-- lock-lint-ignore pg/require-concurrent-index: new empty table
CREATE INDEX a ON t (a);
CREATE INDEX b ON t (b); -- expect: pg/require-concurrent-index
CREATE INDEX c ON t (c); -- lock-lint-ignore pg/require-concurrent-index: tiny lookup table
-- lock-lint-disable-next-line pg/require-concurrent-index

-- another comment in between
CREATE INDEX d ON t (d);
-- lock-lint-ignore pg/missing-lock-timeout, pg/not-null-without-not-valid: small table
ALTER TABLE t
  ALTER COLUMN a SET NOT NULL;
-- lock-lint-ignore pg/missing-lock-timeout: wrong rule for the next statement
CREATE INDEX e ON t (e); -- expect: pg/require-concurrent-index
ALTER TABLE t ALTER COLUMN b SET NOT NULL; -- expect: pg/missing-lock-timeout, pg/not-null-without-not-valid
SELECT '-- lock-lint-ignore pg/require-concurrent-index'; CREATE INDEX f ON t (f); -- expect: pg/require-concurrent-index
