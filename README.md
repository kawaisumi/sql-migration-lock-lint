# sql-migration-lock-lint

[![CI](https://github.com/kawaisumi/sql-migration-lock-lint/actions/workflows/ci.yml/badge.svg)](https://github.com/kawaisumi/sql-migration-lock-lint/actions/workflows/ci.yml)

A SQL migration linter for **MySQL 8** and **PostgreSQL** that knows which DDL locks or rewrites your tables **on your exact server version**. It runs as a CLI, in CI with SARIF, and as an **MCP server**, so AI coding agents can check the SQL they write and fix it themselves.

The same statement gets a different answer on two MySQL patch releases:

```console
$ echo "ALTER TABLE users ADD COLUMN nickname VARCHAR(50) AFTER email, ALGORITHM=INSTANT;" > add.sql

$ lock-lint lint add.sql --dialect mysql --version 8.0.28
add.sql:1:19  error  mysql/add-column-position-lock
  ADD COLUMN "nickname" ... AFTER cannot use ALGORITHM=INSTANT on MySQL 8.0.28.
  why  Before 8.0.29, INSTANT can only add a column at the end of the table. MySQL rejects this statement.
  lock MySQL rejects the statement, so nothing is locked but the migration fails.
  fix  Drop AFTER and add the column at the end. Column order has no effect on queries that name their columns.
       ALTER TABLE users ADD COLUMN nickname VARCHAR(50), ALGORITHM=INSTANT;

$ lock-lint lint add.sql --dialect mysql --version 8.0.30
No problems found (1 file, 1 statement checked)
```

## Why you can trust the answers

- **Checked against real servers.** [`verify/`](verify) runs the DDL on MySQL 8.0.11, 8.0.12, 8.0.20, 8.0.28, 8.0.29, 8.0.30, 8.0.36, 8.4.8, 8.4.9, 9.0, 9.1 and 9.7, and on PostgreSQL 14 to 18. It compares locks, table rewrites and accepted clauses with what the linter says, also for tables with a `FULLTEXT` or functional index, compression, partitions or used up row versions, and executes the suggested SQL. CI repeats this every week.
- **Deterministic.** No model, no network access, no database connection. The same input always gives the same result.
- **No silent pass.** SQL that cannot be parsed is reported as `PARSE_ERROR`, which can be lowered to a warning but not switched off. A statement that no rule covers is listed as unchecked.
- **Your data stays out of the reports.** String literals from your SQL never appear in any output.

## Install

The packages are not on npm yet. Until then, install the tarballs from [Releases](https://github.com/kawaisumi/sql-migration-lock-lint/releases), or build from source:

```sh
git clone https://github.com/kawaisumi/sql-migration-lock-lint.git
cd sql-migration-lock-lint
corepack enable && pnpm install && pnpm build
npm install --global ./packages/cli ./packages/mcp
```

Node.js 20 or later is required.

## Command line

```sh
# A directory of migrations, in natural order
lock-lint lint ./migrations --dialect mysql --version 8.0.28 --fail-on error

# From a pipe, as JSON
echo "CREATE INDEX idx_email ON users(email);" | lock-lint lint --dialect postgres --format json

# For GitHub Code Scanning
lock-lint lint ./db/migrations --dialect postgres --version 15 --format sarif > lock-lint.sarif

# One new file, with the older ones as context
lock-lint lint ./migrations/0042_add_index.sql --history ./migrations --dialect mysql --version 8.0.36

lock-lint explain mysql/add-column-position-lock
```

Files in one run are read as one history, and `--history` adds earlier files without reporting them. A `CHECK ... NOT VALID` that an earlier file validated makes a later `SET NOT NULL` safe, and column types from `CREATE TABLE` allow exact answers about `varchar(50)` to `varchar(100)`. Down migrations are checked, but do not change that history.

| Exit code | Meaning |
| --- | --- |
| 0 | Nothing at or above `--fail-on` (default: `error`) |
| 1 | Findings at or above `--fail-on` |
| 2 | The check did not run: bad option, missing file, empty directory |

Without `--version` the oldest supported release is assumed (MySQL 8.0.0, PostgreSQL 14), which gives the strictest answer.

## MCP server for AI coding agents

The server uses stdio and offers three read-only tools.

| Tool | Purpose |
| --- | --- |
| `lint_sql({ sql, dialect, version?, mode?, detail? })` | A `verdict`, and findings with `lockImpact` and a `safeRewriteGuide` that contains SQL to use instead |
| `lint_migration_file({ path, dialect, version?, historyDir?, detail? })` | The same for a `.sql` file or a whole directory inside the project |
| `explain_rule({ ruleId, dialect })` | Locking background, version differences and a safe template |

Answers are compact by default: an explanation is given with the first finding that needs it and not repeated. `detail: "full"` repeats it.

Claude Code:

```sh
claude mcp add sql-migration-lock-lint -- sql-migration-lock-lint-mcp
```

Cursor and other clients (`mcp.json`):

```json
{
  "mcpServers": {
    "sql-migration-lock-lint": { "command": "sql-migration-lock-lint-mcp", "args": ["--root", "/path/to/project"] }
  }
}
```

A line such as this in `CLAUDE.md` or `AGENTS.md` makes agents use it:

> After writing or changing a SQL migration, call `lint_sql` with our server version (MySQL 8.0.28) and apply `safeRewriteGuide` until `verdict` is `safe`. If it is `unchecked`, tell me which statements nobody checked.

## Rules

| Rule | Severity | Finds |
| --- | --- | --- |
| `mysql/unsafe-column-type-change` | error | `MODIFY` / `CHANGE` / `CONVERT TO` that copies the table and blocks writes |
| `mysql/missing-lock-clause` | error to info | Everything else that blocks writes (error), rebuilds online (warning) or has no clause to guarantee an online change (info), and clauses the server rejects |
| `mysql/add-column-position-lock` | warning | `ADD COLUMN ... FIRST / AFTER` that rebuilds the table before 8.0.29 |
| `mysql/drop-column-rebuild` | warning | `DROP COLUMN` that rebuilds the table: before 8.0.29, or when the column is indexed |
| `mysql/instant-ddl-bug` | error | `INSTANT` add or drop of a column on 8.0.29, which can corrupt data |
| `pg/require-concurrent-index` | error | `CREATE INDEX`, `DROP INDEX`, `REINDEX`, `ADD UNIQUE` and `ADD PRIMARY KEY` that build under a lock, and `CONCURRENTLY` inside a transaction |
| `pg/table-rewrite` | error | `ADD COLUMN` with a volatile default, serial or stored generated column, `VACUUM FULL`, `CLUSTER`, `SET UNLOGGED`, `REFRESH MATERIALIZED VIEW` |
| `pg/constraint-without-not-valid` | error | `ADD FOREIGN KEY` / `ADD CHECK` without `NOT VALID` |
| `pg/not-null-without-not-valid` | error | `SET NOT NULL` without a validated `CHECK` |
| `pg/alter-column-type-rewrite` | error | `ALTER COLUMN TYPE` that rewrites the table |
| `pg/missing-lock-timeout` | warning | Blocking DDL without `lock_timeout` |
| `sql/dml-without-where` | error | `UPDATE` / `DELETE` without a `WHERE`, or with one that is always true |
| `sql/non-sargable-predicate` | warning | `DATE(created_at) = ...`, `LOWER(email) = ...` |
| `sql/leading-wildcard-like` | warning | `LIKE '%keyword'` |
| `sql/limit-without-order-by` | warning | `LIMIT` without `ORDER BY`, very large `OFFSET` |

Severity follows from what happens to your users. **Error**: writes are blocked for as long as the table is large, data is at risk, or the server rejects the statement. **Warning**: the table is rebuilt while writes continue, or the answer depends on something the SQL does not show, such as the old type of a column. **Info**: a hint.

Tables created in the same run are exempt from the locking rules. After `CREATE TABLE IF NOT EXISTS` the table may have existed before, so findings are kept, one level lower.

### Verdict

Every result has a `verdict`, so "nothing found" is never confused with "nothing checked":

| Verdict | Meaning |
| --- | --- |
| `safe` | Every statement was checked, and at most hints are left |
| `unchecked` | Nothing was found, but some statements have no rule. Each one is listed as `UNCHECKED_STATEMENT` (info) |
| `unsafe` | At least one error or warning |

### Suggested SQL

`safeRewriteGuide.sql` is complete and can run as it is. It is left out when your statement holds text values, because those are never repeated: `steps` then says what to change. `safeRewriteGuide.template` has `<placeholders>` and fails until you fill them in. For a column type change it is a full recipe with triggers that keep both columns in sync. [`verify/type-change.mjs`](verify/type-change.mjs) runs that recipe on real servers while another session keeps writing, and checks that no write is lost.

## Exceptions

```sql
-- lock-lint-ignore pg/require-concurrent-index: new empty table
CREATE INDEX idx_a ON settings (a);

CREATE INDEX idx_b ON settings (b); -- lock-lint-ignore pg/require-concurrent-index: tiny lookup table
```

The comment covers one statement: the one on its line, or the next one. `lock-lint-disable-next-line` works as well. A misspelled rule name is reported instead of being ignored.

`.locklintrc.json` in the project root:

```json
{
  "dialect": "postgres",
  "version": "15",
  "failOn": "error",
  "rules": {
    "sql/leading-wildcard-like": "off",
    "sql/limit-without-order-by": ["warning", { "maxOffset": 5000 }]
  }
}
```

## GitHub Actions

```yaml
permissions:
  contents: read
  security-events: write
steps:
  - uses: actions/checkout@v7
  - run: lock-lint lint ./migrations --dialect postgres --version 15 --format sarif > lock-lint.sarif
  - uses: github/codeql-action/upload-sarif@v4
    if: always()
    with:
      sarif_file: lock-lint.sarif
```

## Limits

- Only the SQL text is analyzed. Table sizes are not visible, and existing indexes, column types or options such as `ROW_FORMAT=COMPRESSED` only when the migration that created them is part of the run.
- SQL inside application code, and the bodies of functions, procedures and triggers, are not checked. Static SQL in PostgreSQL `DO` blocks is checked.
- MySQL `CREATE PROCEDURE` and compound triggers are reported as `PARSE_ERROR`.
- PostgreSQL syntax is parsed with the PostgreSQL 18 grammar, so syntax that is too new for your server is not reported.
- One file may take up to 60 seconds in the CLI and 10 seconds in the MCP server. After that it is reported as not checked.
- MariaDB, Aurora-specific DDL and other forks are not verified.

## Alternatives

[squawk](https://github.com/sbdchd/squawk) and [MigrationPilot](https://github.com/mickelsamuel/migrationpilot) have many more rules for PostgreSQL. Use one of them if PostgreSQL is all you need. This project focuses on MySQL patch-level differences, on verified answers, and on one tool for both databases.

## Development

See [CLAUDE.md](CLAUDE.md) for the working rules and [SECURITY.md](SECURITY.md) for the threat model. MIT licensed.
