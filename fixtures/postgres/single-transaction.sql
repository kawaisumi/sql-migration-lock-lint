-- test: dialect=postgres version=15 singleTransaction=true
SET LOCAL lock_timeout = '5s';
ALTER TABLE orders ADD CONSTRAINT positive CHECK (amount > 0) NOT VALID;
ALTER TABLE orders VALIDATE CONSTRAINT positive; -- expect: pg/long-lock-in-transaction(error)
CREATE INDEX CONCURRENTLY i ON orders (amount); -- expect: pg/require-concurrent-index(error)
COMMIT;
ALTER TABLE orders VALIDATE CONSTRAINT positive; -- ok: pg/long-lock-in-transaction
