-- test: dialect=mysql version=8.0.36
USE scratch;
CREATE TABLE users (id INT PRIMARY KEY, a INT);
ALTER TABLE users MODIFY a BIGINT; -- ok: mysql/unsafe-column-type-change
USE prod;
ALTER TABLE users MODIFY a BIGINT; -- expect: mysql/unsafe-column-type-change(error)
