-- test: dialect=mysql version=8.0.36
ALTER TABLE users ADD INDEX i ((lower(email))), ALGORITHM=INPLACE, LOCK=NONE; -- expect: mysql/missing-lock-clause(error)
ALTER TABLE users ADD INDEX i ((lower(email))), ALGORITHM=INPLACE, LOCK=SHARED; -- expect: mysql/missing-lock-clause(info)
