-- test: dialect=mysql version=8.0.36
-- Types known from CREATE TABLE allow precise answers. The rename makes the table "existing" for the rules.
CREATE TABLE IF NOT EXISTS users (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  nick VARCHAR(50),
  bio VARCHAR(300) NOT NULL DEFAULT '',
  role ENUM('a','b') NOT NULL,
  age INT,
  KEY idx_nick (nick)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
ALTER TABLE users MODIFY nick VARCHAR(60), ALGORITHM=INPLACE, LOCK=NONE; -- ok: mysql/unsafe-column-type-change
ALTER TABLE users MODIFY nick VARCHAR(100), ALGORITHM=INPLACE, LOCK=NONE; -- expect: mysql/unsafe-column-type-change
ALTER TABLE users MODIFY bio VARCHAR(500) NOT NULL, ALGORITHM=INPLACE, LOCK=NONE; -- ok: mysql/unsafe-column-type-change
ALTER TABLE users MODIFY bio VARCHAR(400) NOT NULL, ALGORITHM=INPLACE, LOCK=NONE; -- expect: mysql/unsafe-column-type-change
ALTER TABLE users MODIFY role ENUM('a','b','c') NOT NULL, ALGORITHM=INSTANT; -- ok: mysql/unsafe-column-type-change
ALTER TABLE users MODIFY role ENUM('c','a','b') NOT NULL, ALGORITHM=INPLACE; -- expect: mysql/unsafe-column-type-change, mysql/missing-lock-clause
ALTER TABLE users MODIFY age INT NOT NULL, ALGORITHM=INPLACE, LOCK=NONE; -- ok: mysql/unsafe-column-type-change
ALTER TABLE users MODIFY age BIGINT, ALGORITHM=INPLACE, LOCK=NONE; -- expect: mysql/unsafe-column-type-change
