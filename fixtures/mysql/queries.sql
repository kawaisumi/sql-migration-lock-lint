-- test: dialect=mysql version=8.0.36
UPDATE users SET plan = 'free'; -- expect: sql/dml-without-where
DELETE FROM sessions; -- expect: sql/dml-without-where
DELETE FROM sessions WHERE 1 = 1; -- expect: sql/dml-without-where
UPDATE users SET plan = 'free' WHERE id = 5; -- ok: sql/dml-without-where
DELETE FROM sessions WHERE expires_at < NOW() ORDER BY id LIMIT 1000; -- ok: sql/dml-without-where
UPDATE users u JOIN plans p ON p.id = u.plan_id SET u.plan = p.name WHERE p.active = 1; -- ok: sql/dml-without-where

SELECT * FROM orders WHERE DATE(created_at) = '2026-01-01'; -- expect: sql/non-sargable-predicate
SELECT id FROM users
WHERE active = 1
  AND LOWER(email) = 'a@example.com'; -- expect: sql/non-sargable-predicate
SELECT id FROM orders WHERE EXTRACT(YEAR FROM created_at) IN (2025, 2026); -- expect: sql/non-sargable-predicate
SELECT id FROM orders WHERE CAST(created_at AS DATE) BETWEEN '2026-01-01' AND '2026-01-31'; -- expect: sql/non-sargable-predicate
SELECT * FROM orders WHERE created_at >= DATE('2026-01-01') AND created_at < NOW() - INTERVAL 1 DAY; -- ok: sql/non-sargable-predicate
SELECT LOWER(email) FROM users WHERE email = LOWER('A@example.com'); -- ok: sql/non-sargable-predicate
SELECT u.id FROM users u WHERE EXISTS (SELECT 1 FROM t WHERE u.email = LOWER(t.email)); -- ok: sql/non-sargable-predicate

SELECT * FROM users WHERE email LIKE '%@example.com'; -- expect: sql/leading-wildcard-like
SELECT * FROM users WHERE email LIKE CONCAT('%', ?, '%'); -- expect: sql/leading-wildcard-like
SELECT * FROM users WHERE email LIKE 'alice%'; -- ok: sql/leading-wildcard-like
SELECT * FROM users WHERE email LIKE CONCAT(?, '%'); -- ok: sql/leading-wildcard-like
SELECT * FROM users WHERE note = '% off'; -- ok: sql/leading-wildcard-like

SELECT * FROM orders LIMIT 20; -- expect: sql/limit-without-order-by
SELECT * FROM orders ORDER BY id LIMIT 100000, 20; -- expect: sql/limit-without-order-by
SELECT * FROM orders ORDER BY id LIMIT 20 OFFSET 50000; -- expect: sql/limit-without-order-by
SELECT * FROM orders ORDER BY id LIMIT 20 OFFSET 40; -- ok: sql/limit-without-order-by
SELECT * FROM users WHERE email = ? LIMIT 1; -- ok: sql/limit-without-order-by
SELECT COUNT(*) FROM users LIMIT 1; -- ok: sql/limit-without-order-by
SELECT id FROM a UNION SELECT id FROM b ORDER BY id LIMIT 5; -- ok: sql/limit-without-order-by
SELECT * FROM t FORCE INDEX (i) WHERE a <=> 1;
INSERT INTO t (a) VALUES (1) AS new ON DUPLICATE KEY UPDATE a = new.a;
