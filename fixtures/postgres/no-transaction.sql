-- test: dialect=postgres version=15 singleTransaction=true
-- +goose NO TRANSACTION
SET lock_timeout = '5s';
ALTER TABLE orders ADD CONSTRAINT positive CHECK (amount > 0) NOT VALID;
ALTER TABLE orders VALIDATE CONSTRAINT positive; -- ok: pg/long-lock-in-transaction
CREATE INDEX CONCURRENTLY i ON orders (amount); -- ok: pg/require-concurrent-index
