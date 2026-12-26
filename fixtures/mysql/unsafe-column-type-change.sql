-- test: dialect=mysql version=8.0.36
SET SESSION lock_wait_timeout = 5;
ALTER TABLE orders MODIFY COLUMN amount BIGINT NOT NULL; -- expect: mysql/unsafe-column-type-change, mysql/missing-lock-clause
ALTER TABLE users CHANGE COLUMN name full_name VARCHAR(255) CHARACTER SET utf8mb4, ALGORITHM=COPY; -- expect: mysql/unsafe-column-type-change, mysql/missing-lock-clause
ALTER TABLE users CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci; -- expect: mysql/unsafe-column-type-change, mysql/missing-lock-clause
ALTER TABLE users -- expect: mysql/missing-lock-clause
  ADD INDEX idx_a (a),
  MODIFY COLUMN age SMALLINT UNSIGNED, -- expect: mysql/unsafe-column-type-change
  LOCK=SHARED;

-- MySQL refuses a copy under these clauses, so nothing can lock.
ALTER TABLE users MODIFY COLUMN name VARCHAR(60), ALGORITHM=INPLACE, LOCK=NONE; -- ok: mysql/unsafe-column-type-change
ALTER TABLE users MODIFY COLUMN role ENUM('a','b','c'), ALGORITHM=INSTANT; -- ok: mysql/unsafe-column-type-change
ALTER TABLE users ALTER COLUMN role SET DEFAULT 'a'; -- ok: mysql/unsafe-column-type-change
ALTER TABLE users ADD COLUMN amount_new BIGINT NULL, ALGORITHM=INSTANT; -- ok: mysql/unsafe-column-type-change
