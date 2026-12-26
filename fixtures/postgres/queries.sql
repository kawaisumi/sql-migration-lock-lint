-- test: dialect=postgres version=15
UPDATE users SET plan = 'free'; -- expect: sql/dml-without-where
WITH gone AS (
  DELETE FROM sessions RETURNING id -- expect: sql/dml-without-where
) SELECT count(*) FROM gone;
UPDATE users SET plan = 'free' WHERE id = $1; -- ok: sql/dml-without-where
DELETE FROM sessions WHERE expires_at < now(); -- ok: sql/dml-without-where

SELECT * FROM orders WHERE date(created_at) = '2026-01-01'; -- expect: sql/non-sargable-predicate
SELECT * FROM orders WHERE created_at::date = '2026-01-01'; -- expect: sql/non-sargable-predicate
SELECT id FROM users WHERE id = 1 OR lower(email) LIKE 'a%'; -- expect: sql/non-sargable-predicate
SELECT * FROM orders WHERE created_at >= date_trunc('day', now()); -- ok: sql/non-sargable-predicate
SELECT id FROM users WHERE lower('A') = email; -- ok: sql/non-sargable-predicate
CREATE INDEX CONCURRENTLY idx_accounts_email ON accounts (lower(login));
SELECT id FROM accounts WHERE lower(login) = 'a'; -- ok: sql/non-sargable-predicate

SELECT * FROM users WHERE email LIKE '%@example.com'; -- expect: sql/leading-wildcard-like
SELECT * FROM users WHERE email ILIKE '%' || ? || '%'; -- expect: sql/leading-wildcard-like
SELECT * FROM users WHERE email LIKE 'alice%'; -- ok: sql/leading-wildcard-like
SELECT * FROM users WHERE email LIKE $1; -- ok: sql/leading-wildcard-like

SELECT * FROM orders LIMIT 20; -- expect: sql/limit-without-order-by
SELECT * FROM orders ORDER BY id LIMIT 20 OFFSET 100000; -- expect: sql/limit-without-order-by
SELECT * FROM (SELECT * FROM orders FETCH FIRST 5 ROWS ONLY) o; -- expect: sql/limit-without-order-by
SELECT * FROM orders ORDER BY id LIMIT 20; -- ok: sql/limit-without-order-by
SELECT EXISTS (SELECT 1 FROM orders WHERE total > 5 LIMIT 1); -- ok: sql/limit-without-order-by
