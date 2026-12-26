-- test: dialect=mysql version=8.0.36
ALTER TABLE users ADD INDEX idx_email (email); -- expect: mysql/missing-lock-clause
ALTER TABLE users ADD INDEX idx_email (email), ALGORITHM=INPLACE; -- expect: mysql/missing-lock-clause
ALTER TABLE users ADD INDEX idx_email (email), LOCK=SHARED; -- expect: mysql/missing-lock-clause
ALTER TABLE users ADD COLUMN a INT, ALGORITHM=INSTANT, LOCK=NONE; -- expect: mysql/missing-lock-clause
ALTER TABLE users ADD COLUMN a INT, ADD INDEX i (a), ALGORITHM=INSTANT; -- expect: mysql/missing-lock-clause
ALTER TABLE users ADD FULLTEXT INDEX ft (bio), ALGORITHM=INPLACE, LOCK=NONE; -- expect: mysql/missing-lock-clause
ALTER TABLE orders ADD CONSTRAINT fk_user FOREIGN KEY (user_id) REFERENCES users (id), ALGORITHM=INPLACE, LOCK=NONE; -- expect: mysql/missing-lock-clause
ALTER TABLE orders ADD CONSTRAINT positive CHECK (amount > 0); -- expect: mysql/missing-lock-clause
ALTER TABLE users ENGINE=InnoDB; -- expect: mysql/missing-lock-clause

ALTER TABLE users ADD INDEX idx_email (email), ALGORITHM=INPLACE, LOCK=NONE; -- ok: mysql/missing-lock-clause
ALTER TABLE users ADD INDEX idx_email (email), LOCK=NONE; -- ok: mysql/missing-lock-clause
ALTER TABLE users ADD COLUMN a INT, ALGORITHM=INSTANT; -- ok: mysql/missing-lock-clause
ALTER TABLE users ADD FULLTEXT INDEX ft (bio), ALGORITHM=INPLACE, LOCK=SHARED; -- ok: mysql/missing-lock-clause
ALTER TABLE users RENAME COLUMN a TO b; -- ok: mysql/missing-lock-clause
ALTER TABLE users COMMENT = 'people'; -- ok: mysql/missing-lock-clause
SET foreign_key_checks = 0;
ALTER TABLE orders ADD CONSTRAINT fk_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE, ALGORITHM=INPLACE, LOCK=NONE; -- ok: mysql/missing-lock-clause
SET foreign_key_checks = 1;

CREATE TABLE fresh (id INT PRIMARY KEY, a INT);
ALTER TABLE fresh ADD INDEX idx_a (a), MODIFY a BIGINT; -- ok: mysql/missing-lock-clause, mysql/unsafe-column-type-change
