-- test: dialect=postgres version=15
-- 中文註解：位置必須以字元計算，不是 UTF-8 位元組
DO $$ BEGIN -- expect: pg/missing-lock-timeout
  -- 這裡也是 🚀
  ALTER TABLE orders ADD CONSTRAINT fk FOREIGN KEY (user_id) REFERENCES users (id); -- expect: pg/constraint-without-not-valid
  UPDATE users SET plan = '免費'; -- expect: sql/dml-without-where, pg/long-lock-in-transaction(error)
  EXECUTE 'DROP TABLE x'; -- expect: PARSE_ERROR
EXCEPTION WHEN duplicate_object THEN null;
END $$;
