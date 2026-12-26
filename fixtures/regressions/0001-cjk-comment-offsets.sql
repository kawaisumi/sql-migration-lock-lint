-- test: dialect=postgres version=15
/* 這段註解有很多多位元組字元，libpg-query 回報的是 UTF-8 位元組位置 🚀🚀🚀 */
SELECT '免費方案' AS "方案",
  id
FROM orders
WHERE note = '日本語テキスト'
  AND lower(email) = 'x' -- expect: sql/non-sargable-predicate
LIMIT 5; -- expect: sql/limit-without-order-by
