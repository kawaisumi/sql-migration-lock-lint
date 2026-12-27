-- test: dialect=postgres version=15
SET lock_timeout = '5s';
ALTER TABLE orders ADD CONSTRAINT fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE; -- expect: pg/constraint-without-not-valid(error)
ALTER TABLE orders ADD FOREIGN KEY (user_id) REFERENCES users; -- expect: pg/constraint-without-not-valid(error)
ALTER TABLE orders ADD CONSTRAINT positive CHECK (amount > 0); -- expect: pg/constraint-without-not-valid(error)
ALTER TABLE orders ADD COLUMN state text CHECK (state <> ''); -- expect: pg/constraint-without-not-valid(error)
ALTER TABLE orders ADD COLUMN plan_id int DEFAULT 1 REFERENCES plans (id) ON DELETE SET NULL; -- expect: pg/constraint-without-not-valid(error)
ALTER TABLE orders ADD COLUMN user_id int REFERENCES users (id); -- ok: pg/constraint-without-not-valid
ALTER TABLE orders ADD CONSTRAINT fk FOREIGN KEY (user_id) REFERENCES users (id) NOT VALID; -- ok: pg/constraint-without-not-valid
ALTER TABLE orders VALIDATE CONSTRAINT fk; -- expect: pg/long-lock-in-transaction(info)
ALTER TABLE orders ADD CONSTRAINT positive CHECK (amount > 0) NOT VALID; -- ok: pg/constraint-without-not-valid
