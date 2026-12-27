-- test: dialect=mysql version=8.0.36
SET sql_mode = 'NO_BACKSLASH_ESCAPES'; -- expect: PARSE_ERROR
SET SESSION sql_mode = CONCAT(@@sql_mode, ',ANSI_QUOTES'); -- expect: PARSE_ERROR
SET @old = @@sql_mode, sql_mode = 'NO_AUTO_VALUE_ON_ZERO'; -- ok: PARSE_ERROR
SET sql_mode = @old; -- ok: PARSE_ERROR
