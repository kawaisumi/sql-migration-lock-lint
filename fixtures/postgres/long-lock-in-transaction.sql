-- test: dialect=postgres version=15
SET lock_timeout = '5s';
BEGIN;
ALTER TABLE orders ADD CONSTRAINT fk FOREIGN KEY (user_id) REFERENCES users (id) NOT VALID;
ALTER TABLE orders VALIDATE CONSTRAINT fk; -- expect: pg/long-lock-in-transaction(error)
COMMIT;
BEGIN;
ALTER TABLE orders ADD COLUMN total int;
UPDATE orders SET total = price * amount WHERE total IS NULL; -- expect: pg/long-lock-in-transaction(warning)
COMMIT;
BEGIN;
ALTER TABLE orders ADD COLUMN state int;
INSERT INTO log SELECT * FROM orders; -- expect: pg/long-lock-in-transaction(warning)
COMMIT AND CHAIN;
ALTER TABLE orders VALIDATE CONSTRAINT fk; -- ok: pg/long-lock-in-transaction
COMMIT;

ALTER TABLE orders ADD CONSTRAINT fk2 FOREIGN KEY (user_id) REFERENCES users (id) NOT VALID, VALIDATE CONSTRAINT fk; -- expect: pg/long-lock-in-transaction(error)

ALTER TABLE orders ADD COLUMN note text;
UPDATE orders SET note = '' WHERE note IS NULL; -- ok: pg/long-lock-in-transaction
BEGIN;
ALTER TABLE orders ADD COLUMN c int;
UPDATE orders SET c = 1 WHERE id BETWEEN 1 AND 1000; -- ok: pg/long-lock-in-transaction
INSERT INTO settings (name) VALUES ('x'); -- ok: pg/long-lock-in-transaction
COMMIT;
BEGIN;
CREATE TABLE fresh (id int PRIMARY KEY, c int);
ALTER TABLE fresh ADD COLUMN d int;
INSERT INTO fresh SELECT id, c FROM orders; -- ok: pg/long-lock-in-transaction
COMMIT;
