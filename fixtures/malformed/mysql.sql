-- test: dialect=mysql version=8.0.36
ALTER TABLE users DROP COLUMN a, garbage; -- expect: PARSE_ERROR
ALTER TABLE users ADD COLUMN a INTT; -- expect: PARSE_ERROR
ALTER TABLE users; -- expect: PARSE_ERROR
ALTER TABLE users ADD COLUMN a INT,, ADD b INT; -- expect: PARSE_ERROR
ALTER TABLE users MODIFY a INT, ALGORITHM=FAST; -- expect: PARSE_ERROR
ALTER TABLE users ADD COLUMN a INT NOTT NULL; -- expect: PARSE_ERROR
CREATE TABLE t (id INT NOTT NULL); -- expect: PARSE_ERROR
SELEC 1; -- expect: PARSE_ERROR
foo = 1; -- expect: PARSE_ERROR
DELETE FROM users WHERE; -- expect: PARSE_ERROR
CREATE TRIGGER x BEFORE INSERT ON t FOR EACH ROW BEGIN SET NEW.a = 1 END; -- expect: PARSE_ERROR
UPDATE users SET plan = 'free'; -- expect: sql/dml-without-where
SELECT 'unterminated; -- expect: PARSE_ERROR
