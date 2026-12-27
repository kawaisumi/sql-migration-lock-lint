-- test: dialect=postgres version=15
CREATE INDEX idx_users_email ON users (email); -- expect: pg/require-concurrent-index
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email ON public.users (email); -- expect: pg/require-concurrent-index
DROP INDEX idx_users_email; -- expect: pg/require-concurrent-index
CREATE INDEX CONCURRENTLY idx_users_email ON users (email); -- ok: pg/require-concurrent-index
DROP INDEX CONCURRENTLY IF EXISTS idx_users_email; -- ok: pg/require-concurrent-index
CREATE TABLE fresh (id int PRIMARY KEY, a int);
CREATE INDEX idx_fresh_a ON public.fresh (a); -- ok: pg/require-concurrent-index
DROP INDEX idx_fresh_a; -- ok: pg/require-concurrent-index
CREATE TABLE IF NOT EXISTS maybe_old (id int);
CREATE INDEX idx_maybe ON maybe_old (id); -- expect: pg/require-concurrent-index(warning)

SET lock_timeout = '5s';
ALTER TABLE users ADD CONSTRAINT users_email_key UNIQUE (email); -- expect: pg/require-concurrent-index(error)
ALTER TABLE users ADD PRIMARY KEY (id); -- expect: pg/require-concurrent-index(error)
ALTER TABLE users ADD COLUMN code text UNIQUE; -- expect: pg/require-concurrent-index(error)
ALTER TABLE rooms ADD CONSTRAINT no_overlap EXCLUDE USING gist (during WITH &&); -- expect: pg/require-concurrent-index
ALTER TABLE users ADD CONSTRAINT users_email_key UNIQUE USING INDEX users_email_idx; -- ok: pg/require-concurrent-index
ALTER TABLE fresh ADD CONSTRAINT fresh_a_key UNIQUE (a); -- ok: pg/require-concurrent-index
REINDEX TABLE users; -- expect: pg/require-concurrent-index(error)
REINDEX (CONCURRENTLY) TABLE users; -- ok: pg/require-concurrent-index
REINDEX INDEX CONCURRENTLY users_email_idx; -- ok: pg/require-concurrent-index

BEGIN;
CREATE INDEX CONCURRENTLY idx_a ON users (a); -- expect: pg/require-concurrent-index(error)
DROP INDEX CONCURRENTLY idx_a; -- expect: pg/require-concurrent-index(error)
COMMIT;
DO $$ BEGIN
  CREATE INDEX CONCURRENTLY idx_a ON users (a); -- expect: pg/require-concurrent-index(error)
END $$;
CREATE INDEX CONCURRENTLY idx_a ON users (a); -- ok: pg/require-concurrent-index
