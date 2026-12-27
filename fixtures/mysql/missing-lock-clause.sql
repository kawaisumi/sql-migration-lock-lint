-- test: dialect=mysql version=8.0.36
ALTER TABLE users ADD INDEX idx_email (email); -- expect: mysql/missing-lock-clause(info)
ALTER TABLE users ADD INDEX idx_email (email), ALGORITHM=INPLACE; -- expect: mysql/missing-lock-clause(info)
ALTER TABLE users ADD INDEX idx_email (email), LOCK=SHARED; -- expect: mysql/missing-lock-clause(error)
ALTER TABLE users ADD COLUMN a INT, ALGORITHM=INSTANT, LOCK=NONE; -- expect: mysql/missing-lock-clause(error)
ALTER TABLE users ADD COLUMN a INT, ADD INDEX i (a), ALGORITHM=INSTANT; -- expect: mysql/missing-lock-clause(error)
ALTER TABLE users ADD FULLTEXT INDEX ft (bio), ALGORITHM=INPLACE, LOCK=NONE; -- expect: mysql/missing-lock-clause(error)
ALTER TABLE orders ADD CONSTRAINT fk_user FOREIGN KEY (user_id) REFERENCES users (id), ALGORITHM=INPLACE, LOCK=NONE; -- expect: mysql/missing-lock-clause(error)
ALTER TABLE orders ADD CONSTRAINT positive CHECK (amount > 0); -- expect: mysql/missing-lock-clause(error)
ALTER TABLE users ENGINE=InnoDB; -- expect: mysql/missing-lock-clause(warning)

ALTER TABLE users ADD INDEX idx_email (email), ALGORITHM=INPLACE, LOCK=NONE; -- ok: mysql/missing-lock-clause
ALTER TABLE users ADD INDEX idx_email (email), LOCK=NONE; -- ok: mysql/missing-lock-clause
ALTER TABLE users ADD COLUMN a INT, ALGORITHM=INSTANT; -- ok: mysql/missing-lock-clause
ALTER TABLE users ADD FULLTEXT INDEX ft (bio), ALGORITHM=INPLACE, LOCK=SHARED; -- expect: mysql/missing-lock-clause(info)
ALTER TABLE users RENAME COLUMN a TO b; -- ok: mysql/missing-lock-clause
ALTER TABLE users COMMENT = 'people'; -- ok: mysql/missing-lock-clause
SET foreign_key_checks = 0;
ALTER TABLE orders ADD CONSTRAINT fk_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE, ALGORITHM=INPLACE, LOCK=NONE; -- expect: mysql/missing-lock-clause(info)
SET foreign_key_checks = 1;

CREATE TABLE fresh (id INT PRIMARY KEY, a INT);
ALTER TABLE fresh ADD INDEX idx_a (a), MODIFY a BIGINT; -- ok: mysql/missing-lock-clause, mysql/unsafe-column-type-change

-- CREATE INDEX, DROP INDEX and OPTIMIZE TABLE run as ALTER TABLE.
CREATE INDEX idx_a ON users (a); -- expect: mysql/missing-lock-clause(info)
CREATE INDEX idx_a ON users (a) ALGORITHM=INPLACE LOCK=NONE; -- ok: mysql/missing-lock-clause
CREATE INDEX idx_a ON users (a) ALGORITHM=COPY LOCK=EXCLUSIVE; -- expect: mysql/missing-lock-clause(error)
CREATE FULLTEXT INDEX ft ON users (bio); -- expect: mysql/missing-lock-clause(error)
CREATE INDEX idx_lower ON users ((lower(email))) ALGORITHM=INPLACE LOCK=NONE; -- expect: mysql/missing-lock-clause(error)
DROP INDEX idx_a ON users; -- ok: mysql/missing-lock-clause
DROP INDEX idx_a ON users ALGORITHM=INSTANT; -- expect: mysql/missing-lock-clause(error)
OPTIMIZE TABLE users; -- expect: mysql/missing-lock-clause(warning)

ALTER TABLE users ADD COLUMN created DATETIME DEFAULT (NOW()); -- expect: mysql/missing-lock-clause(error)
ALTER TABLE users ADD COLUMN created DATETIME DEFAULT NOW(), ALGORITHM=INSTANT; -- ok: mysql/missing-lock-clause
ALTER TABLE users ADD COLUMN total INT AS (a + b) VIRTUAL AFTER a; -- expect: mysql/missing-lock-clause(error)
ALTER TABLE users PARTITION BY HASH(id) PARTITIONS 4; -- expect: mysql/missing-lock-clause(error)
ALTER TABLE users ADD PARTITION (PARTITION p3 VALUES LESS THAN (30)); -- ok: mysql/missing-lock-clause
ALTER TABLE users ADD PARTITION PARTITIONS 4; -- expect: mysql/missing-lock-clause(error)
ALTER TABLE users EXCHANGE PARTITION p0 WITH TABLE other; -- expect: UNCHECKED_STATEMENT(info)
