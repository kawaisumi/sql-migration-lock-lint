-- test: dialect=mysql version=8.0.36
DELIMITER $$
CREATE PROCEDURE p() BEGIN DELETE FROM a; DELETE FROM b; END$$ -- expect: PARSE_ERROR
DELIMITER ;
DELETE FROM users; -- expect: sql/dml-without-where
