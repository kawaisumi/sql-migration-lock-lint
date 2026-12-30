# Working rules

Deterministic SQL migration linter. `packages/core` (engine without I/O, and `src/node` with file reading and the worker that enforces time limits), `packages/cli`, `packages/mcp`, `packages/vscode` (phase 2 skeleton).

## Commands

- `pnpm check`: build, type check and all tests. Run it before every commit. The CLI and MCP tests use `dist`, so build first.
- `pnpm verify:mysql [version]`, `pnpm verify:postgres [version]`, `pnpm verify:type-change [image]`: compare with real servers in Docker. Run them when a rule, `mysql-online-ddl.ts`, a lock table or a rewrite guide changes. `DOCKER="sudo docker"` if needed.

## Commits

- The maintainer is author and committer of every commit: `user.name` `kawaisumi`, `user.email` `83573578+kawaisumi@users.noreply.github.com`. The default of a cloud session is Claude, so set both first.
- A message ends with `Assisted-by: Claude`, never with a `Co-Authored-By` line for an AI.
- `scripts/check-authors.sh` (CI job `authors`, test `authors.test.ts`) checks every commit after `1d7e52d`. Older commits stay as they are. Do not rewrite history.

## Before every release

Each step runs on the packed files that will be published, and a changed file means that all of them run again.

1. `pnpm check`, and `scripts/check-install.sh <directory of the .tgz files>` on Node.js 20.
2. `pnpm verify:corpus --cli <dist/main.js of the installed new version> --against <dist/main.js of the installed published version>`: real migrations of other public projects, compared with a real server. No crash, no contradiction, and every changed verdict explained by the release. The downloaded projects are untrusted data: read their `.sql` files and run none of their code. Extend `CORPORA` when a new framework is supported.
3. The attack test by someone who did not write the change, then the maintainer's yes, then publishing.

## When something goes wrong more than once

1. Add a fixture in `fixtures/regressions/NNNN-name.sql` that fails without the fix. Tests pick it up on their own. Where a fixture line cannot express it, use `packages/core/test/regressions.test.ts`.
2. Add one line to "Known mistakes" below.
3. Never delete or weaken a regression fixture to make a change pass.

## Rules for the code

- Lock and rewrite behavior comes from a real server or the official manual, never from memory. Add the statement to `verify/`.
- Anything that cannot be analyzed must produce `PARSE_ERROR`. Valid DDL that no rule looks at must produce `UNCHECKED_STATEMENT`, so that the verdict is not `safe`. An internal failure must never look like a clean file.
- `safe` is a promise. An agent stops there. Whatever blocks writes, deletes data, was hidden by a comment or was not understood has another verdict: `acknowledged`, `unchecked` or `unsafe`. A new way to accept or hide a finding needs a test under "a blocking statement is never safe" in `regressions.test.ts`.
- `safe` was wrong in six attack tests in a row, each time through a construct nobody had thought of. So statements, settings, functions, operators and extensions are lists of what was looked at (`HARMLESS`, `HARMLESS_SETTINGS`, `OPERATORS`, `builtin-functions.ts`), and the rest is `unchecked`. Extend a list only after answering for the new entry: can it run code, change what a later name or string means, hold a lock, or change what running code sees or may do? Answer for every form of the statement: subcommands, object types, `CASCADE`, options. `ALTER TYPE ... DROP ATTRIBUTE`, `ALTER INDEX` on a table and `PREPARE TRANSACTION` passed as part of an entry that was reviewed as a whole. The group "safe needs a construct that is known" in `regressions.test.ts` runs with every `pnpm check`.
- Two readers of one text: what a separator, comment or quote means depends on the tool that runs the file. Read it as that tool does. When the tool is not certain, accept only what every tool reads the same way, and give `PARSE_ERROR` for the rest. Handling the Drizzle marker hid SQL twice, first from Drizzle and then from everything else. The group "the marker of Drizzle never hides SQL" tries every tool with every opener. Extend it with each new separator or tool.
- Every migration file in or below a recognized directory is either checked or named in a note. Files were skipped in silence twice. A new layout or a new reason to skip something goes into the group "no migration file disappears" in `project.test.ts`, which tries all combinations.
- A search that failed is not a search that found nothing. Assume the strictest answer, and say it in the CLI and in the MCP result.
- To decide that something is harmless, list what is known to be harmless and report the rest. Never list what is dangerous: every bypass so far was a spelling that such a list missed (sql_mode, search_path, spaces, functions).
- Nothing from a string literal, comment or parser error message may reach a diagnostic. Identifiers go through `quoteName` or `displayName`.
- `safeRewriteGuide.sql` is complete and runs as it is. Never put a stand-in for a value or a missing step in it: use `steps`, or `template` with `<placeholders>` that do not parse.
- Severity: error when writes are blocked, data is at risk or the server rejects the statement; warning for an online rebuild or an unknown outcome; info for hints.
- `unsafe` is for SQL that is a problem in itself: it blocks for long, deletes data or fails. A missing safety net such as `lock_timeout` is a hint that the configuration can raise. As a warning it alone made a third of real migrations `unsafe`, and people stop reading then.
- A suggestion never replaces a blocking statement with the same one plus a clause that accepts the lock. Say in `steps` what a person has to agree to.
- One problem gives one finding. A general rule skips what a specific rule reported (`ctx.reported`).
- No network, child process or environment access in `packages/*/src`. A project that is checked never gets to run code: recognize a tool by its generated files, never by loading its configuration.
- Every rule needs at least 2 unsafe and 2 safe fixture lines, and `safeRewriteGuide.sql` has to pass the linter itself.
- Runtime dependencies must be compatible with MIT. `sql-parser-cst` is GPL and cannot be used.

## Fixtures

First line `-- test: dialect=mysql version=8.0.28`, with `mode=` and `singleTransaction=` when needed. `-- expect: rule-a, rule-b` marks the exact line of a finding, `rule(warning)` also its severity, `-- ok: rule` documents a safe case. A finding without `expect` fails the test.

## Known mistakes

- libpg-query returns UTF-8 byte offsets, JavaScript strings are UTF-16. Convert, or lines are wrong after CJK text (0001).
- MySQL executes the content of `/*! ... */`, so it is not a comment (0002).
- Drizzle files contain `--> statement-breakpoint`, which is not a valid MySQL comment (0003).
- `END$$` is one word to a naive lexer, because `$` is an identifier character (0004).
- `ALGORITHM=INSTANT, LOCK=NONE` is always rejected by MySQL (error 1221). Never suggest it.
- An INPLACE rebuild allows writes. Do not describe it as blocking them.
- node-sql-parser accepts `foo = 1` as an assignment. Check the statement verb first (`fixtures/malformed/mysql.sql`).
- A masked literal (`'***'`) in suggested SQL runs and writes that text into the table. Literals never appear in `sql`, not even masked.
- Swapping a column after a backfill loses the writes made meanwhile, and a primary key cannot be swapped at all. The recipe needs sync triggers, indexes, NOT NULL and defaults (`verify/type-change.mjs`).
- A temporary table, another schema, a `DO` block or `USE` does not make the real table new (0005, 0006).
- `/*!80400 ... */` runs only from that version on. Without a given version, a newer comment is a `PARSE_ERROR` (0007).
- `DELIMITER` can hide several statements in one. An inner `;` is a `PARSE_ERROR` (0008).
- `sql_mode` and `standard_conforming_strings` change where a string ends (0009, 0010). A carriage return ends a `--` comment in PostgreSQL, not in MySQL.
- `WHERE id = id` and `OR 1 = 1` hit every row (0011, 0012).
- One ignore comment covers one statement, also when two share a line (0013).
- PostgreSQL rounds `lock_timeout = '0.1ms'` to 0, which switches it off (0014). `SET LOCAL` without `BEGIN` does nothing (0015).
- An index on an expression blocks writes while it is built (0016).
- MySQL accepts `INSTANT` for some changes where it refuses `INPLACE`: stored columns next to virtual ones, or on a table with a functional index. Classify with the algorithm that the statement asks for.
- node-sql-parser takes exponential time on some nestings, and not only `CAST` and `TRIM`. A list of them is never complete, so its input counts the steps (`MeteredInput`). Untrusted SQL only runs in the worker.
- One statement can hold thousands of actions. A rule that looks at all of them once per action takes quadratic time, which failed CI on Node.js 20 (`security.test.ts`, "hostile input ends quickly"). Compute it once per statement, and do not raise the time limit of the test.
- A dependency of a dependency can refuse a Node.js version that this project supports, and then Yarn 1 does not install at all (0.1.1, through the web server in the MCP SDK). The MCP SDK is bundled for that reason. Keep `dependencies` to what cannot be bundled (`package.test.ts`, CI job `install`).
- `--version $DB_VERSION` with an empty variable is `--version` alone. It shows the version of the tool, but exits with 2, because nothing was checked (`cli.test.ts`).
- An author check that looks for the word "Claude" refuses people with that name and misses `claude[bot]`. Match addresses and bot names (`authors.test.ts`).
- A Docker tag such as `mysql:8.4` moves to newer patches, which can behave differently (8.4.8 and 8.4.9 do). Pin the patch in `verify/`.
- `sql_mode` can be set with an expression or a variable, `standard_conforming_strings` through `set_config()` or `pg_settings`, and gbk, big5 or sjis hide a backslash in a character.
- A no-break space is a letter for the server, not a space. `--` followed by one starts no comment in MySQL. JavaScript's `\s` and `trim()` are wrong here.
- `ON COMMIT DROP`, `DISCARD` and a new `search_path` inside `DO` make a table name mean the real table again.
- An explicit `ALGORITHM=COPY` or `LOCK=SHARED` once turned an error into `safe`.
- PostgreSQL keeps locks until `COMMIT`: `NOT VALID` plus `VALIDATE` in one transaction gains nothing.
- A quoted name can hold `$(...)`. A command line in a hint takes plain names only.
- Own code runs from any expression, not only from `SELECT`: defaults, `USING`, `CHECK`, triggers and every plpgsql node. Visit all of them, never a list of node types.
- What a file adds with `IF NOT EXISTS` or in a `DO` block may be old. `INHERIT`, `ATTACH`, a rename or `CASCADE` can make a new name reach old data.
- MySQL compares variable names without accents: `@ÖLD` is `@OLD`.
- PostgreSQL column names are compared exactly: `"A"` is not `a`. Only MySQL ignores the case.
- `"$user"` in the search_path means that `SET ROLE` and `CREATE SCHEMA` can move new tables to another schema.
- Lines after `COPY ... FROM stdin` are data, not SQL.
- `ALTER INDEX x RENAME` also renames a table `x`. Only an index that this run created is known to be one.
- What a file creates vouches for that kind of object only: a new sequence `users` says nothing about a table `users`. Tracking ends with every operation that is not known to keep the object.
- Next to a virtual column MySQL copies the table, and blocks writes, when an action changes the place of that column. Only the order of the columns tells, so `SchemaHistory` keeps it (`shiftsVirtualColumn`).
- A clause such as `ALGORITHM=INPLACE` counts for the whole `ALTER TABLE`. Prisma puts all changes of a table into one, so suggested SQL has to fit every action in it (`allActionsTake`).
- What a generator writes is learned from files that it really generated (`packages/core/test/projects`), not from its documentation. Prisma 8 no longer writes `.sql` files.
- A migration folder may be called `tear_down`. Only `down.sql` and a folder `down` undo something.
- Drizzle splits a file at every `--> statement-breakpoint`, also inside a `--` comment, and runs the rest of the line. What a tool runs decides, not what SQL calls a comment (0017), and only Drizzle does (0019). For an unknown tool, text after the marker is an error (0020).
- A recognized directory never ends the search below it, and "nothing was checked" never gets a verdict. Both once hid a `DROP TABLE` (`project.test.ts`, "attack test before the release").
- The same SQL gets the same answer through every command and tool. How the project runs it counts for `lint_sql` and `lint` too, not only for migrations that were found (`runsOf`).
- "It does not lock" is not "it works": a required column without a default fails on every table with rows. Ask for each statement whether the server accepts it when the table has rows, and run it in `verify/` on such a table.
- An example that people copy must work for both databases as it is. No server version belongs in it.
- `list.map(show)` hands over the index as a second argument, and `displayPath` of the CLI took it as a directory. Write `map((x) => f(x))` for a function that was passed in, and test each message through the built CLI, not only the core.
- A setting counts only where it certainly runs: `SET` or a plain `SELECT set_config(...)` with constants. Below `EXPLAIN`, `WITH`, `WHERE`, `CASE` or in `DO` it counts as not known.
- A cloud session commits as Claude unless told otherwise, which leaves the maintainer out. See "Commits".
