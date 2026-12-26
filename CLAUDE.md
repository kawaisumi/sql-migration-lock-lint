# Working rules

Deterministic SQL migration linter. `packages/core` (engine, no I/O), `packages/cli`, `packages/mcp`, `packages/vscode` (phase 2 skeleton).

## Commands

- `pnpm check`: build, type check and all tests. Run it before every commit. The CLI and MCP tests use `dist`, so build first.
- `pnpm verify:mysql [version]`, `pnpm verify:postgres [version]`: compare with real servers in Docker. Run both when a rule, `mysql-online-ddl.ts`, a lock table or a rewrite guide changes. `DOCKER="sudo docker"` if needed.

## When something goes wrong more than once

1. Add a fixture in `fixtures/regressions/NNNN-name.sql` that fails without the fix. Tests pick it up on their own.
2. Add one line to "Known mistakes" below.
3. Never delete or weaken a regression fixture to make a change pass.

## Rules for the code

- Lock and rewrite behavior comes from a real server or the official manual, never from memory. Add the statement to `verify/`.
- Anything that cannot be analyzed must produce `PARSE_ERROR`. An internal failure must never look like a clean file.
- Nothing from a string literal, comment or parser error message may reach a diagnostic. Identifiers go through `quoteName` or `displayName`.
- No network, child process or environment access in `packages/*/src`.
- Every rule needs at least 2 unsafe and 2 safe fixture lines, and `safeRewriteGuide.sql` has to pass the linter itself.
- Runtime dependencies must be compatible with MIT. `sql-parser-cst` is GPL and cannot be used.

## Fixtures

First line `-- test: dialect=mysql version=8.0.28`. `-- expect: rule-a, rule-b` marks the exact line of a finding, `-- ok: rule` documents a safe case. A finding without `expect` fails the test.

## Known mistakes

- libpg-query returns UTF-8 byte offsets, JavaScript strings are UTF-16. Convert, or lines are wrong after CJK text (0001).
- MySQL executes the content of `/*! ... */`, so it is not a comment (0002).
- Drizzle files contain `--> statement-breakpoint`, which is not a valid MySQL comment (0003).
- `END$$` is one word to a naive lexer, because `$` is an identifier character (0004).
- `ALGORITHM=INSTANT, LOCK=NONE` is always rejected by MySQL (error 1221). Never suggest it.
- An INPLACE rebuild allows writes. Do not describe it as blocking them.
- node-sql-parser accepts `foo = 1` as an assignment. Check the statement verb first (`fixtures/malformed/mysql.sql`).
