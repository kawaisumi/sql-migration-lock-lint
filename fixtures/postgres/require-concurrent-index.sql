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
CREATE INDEX idx_maybe ON maybe_old (id); -- expect: pg/require-concurrent-index
