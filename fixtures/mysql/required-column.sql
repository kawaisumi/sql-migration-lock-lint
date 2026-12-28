-- test: dialect=mysql version=8.0.28
ALTER TABLE users ADD COLUMN d DATETIME(3) NOT NULL; -- expect: sql/required-column-without-default(error)
ALTER TABLE users ADD COLUMN d DATE NOT NULL AFTER id; -- expect: sql/required-column-without-default
ALTER TABLE users ADD COLUMN d DATE NOT NULL, ALGORITHM=INSTANT; -- expect: sql/required-column-without-default
ALTER TABLE users ADD COLUMN d DATE NOT NULL, ALGORITHM=INPLACE, LOCK=NONE; -- expect: sql/required-column-without-default
ALTER TABLE users ADD COLUMN p POINT NOT NULL; -- expect: sql/required-column-without-default
ALTER TABLE users ADD COLUMN d DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3), ALGORITHM=INSTANT; -- ok: sql/required-column-without-default
ALTER TABLE users ADD COLUMN d DATE NULL, ALGORITHM=INSTANT; -- ok: sql/required-column-without-default
ALTER TABLE users ADD COLUMN t TIMESTAMP NOT NULL, ALGORITHM=INSTANT; -- ok: sql/required-column-without-default
ALTER TABLE users ADD COLUMN n INT NOT NULL, ALGORITHM=INSTANT; -- ok: sql/required-column-without-default
CREATE TABLE fresh (id INT PRIMARY KEY);
ALTER TABLE fresh ADD COLUMN d DATE NOT NULL; -- ok: sql/required-column-without-default
