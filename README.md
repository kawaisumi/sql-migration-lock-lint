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

- **Checked against real servers.** [`verify/`](verify) runs the DDL on MySQL 8.0.11, 8.0.12, 8.0.20, 8.0.28, 8.0.29, 8.0.30, 8.0.36 and 8.4, and on PostgreSQL 14 to 18. It compares locks, table rewrites and accepted clauses with what the linter says, and executes the suggested SQL. CI repeats this every week.
- **Deterministic.** No model, no network access, no database connection. The same input always gives the same result.
- **No silent pass.** SQL that cannot be parsed is reported as `PARSE_ERROR`. That finding can be lowered to a warning, but not switched off.
- **Your data stays out of the reports.** String literals from your SQL never appear in any output. They are masked as `'***'`.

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

lock-lint explain mysql/add-column-position-lock
```

Files in one run are read as one history. A `CHECK ... NOT VALID` that an earlier file validated makes a later `SET NOT NULL` safe, and column types from `CREATE TABLE` allow exact answers about `varchar(50)` to `varchar(100)`.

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
| `lint_sql({ sql, dialect, version?, mode? })` | Findings with `lockImpact` and a `safeRewriteGuide` that contains SQL to use instead |
| `lint_migration_file({ path, dialect, version? })` | The same for a `.sql` file inside the project |
| `explain_rule({ ruleId, dialect })` | Locking background, version differences and a safe template |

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

> After writing or changing a SQL migration, call `lint_sql` with our server version (MySQL 8.0.28) and apply `safeRewriteGuide` until `safe` is true.

## Rules

| Rule | Severity | Finds |
| --- | --- | --- |
| `mysql/unsafe-column-type-change` | error | `MODIFY` / `CHANGE` / `CONVERT TO` that copies the table and blocks writes |
| `mysql/add-column-position-lock` | error | `ADD COLUMN ... FIRST / AFTER` before 8.0.29 |
| `mysql/drop-column-rebuild` | error | `DROP COLUMN` before 8.0.29 |
| `mysql/missing-lock-clause` | warning | `ALTER TABLE` that may silently fall back to a copy, or a clause the server rejects |
| `pg/require-concurrent-index` | error | `CREATE INDEX` / `DROP INDEX` without `CONCURRENTLY` |
| `pg/missing-lock-timeout` | warning | Blocking DDL without `lock_timeout` |
| `pg/not-null-without-not-valid` | error | `SET NOT NULL` without a validated `CHECK` |
| `pg/alter-column-type-rewrite` | error | `ALTER COLUMN TYPE` that rewrites the table |
| `sql/dml-without-where` | error | `UPDATE` / `DELETE` without an effective `WHERE` |
| `sql/non-sargable-predicate` | warning | `DATE(created_at) = ...`, `LOWER(email) = ...` |
| `sql/leading-wildcard-like` | warning | `LIKE '%keyword'` |
| `sql/limit-without-order-by` | warning | `LIMIT` without `ORDER BY`, very large `OFFSET` |

Findings become warnings where the answer depends on something the SQL does not show, such as the old type of a column. Tables created in the same file are exempt from the locking rules.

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

- Only the SQL text is analyzed. Table sizes, and options such as `ROW_FORMAT=COMPRESSED` on an existing table, are not visible.
- SQL inside application code, and the bodies of functions, procedures and triggers, are not checked. Static SQL in PostgreSQL `DO` blocks is checked.
- MySQL `CREATE PROCEDURE` and compound triggers are reported as `PARSE_ERROR`.
- PostgreSQL syntax is parsed with the PostgreSQL 18 grammar, so syntax that is too new for your server is not reported.
- PostgreSQL `ADD COLUMN` with a volatile default and `ADD CONSTRAINT` without `NOT VALID` have no rule of their own yet.
- MariaDB, Aurora-specific DDL and other forks are not verified.

## Alternatives

[squawk](https://github.com/sbdchd/squawk) and [MigrationPilot](https://github.com/mickelsamuel/migrationpilot) have many more rules for PostgreSQL. Use one of them if PostgreSQL is all you need. This project focuses on MySQL patch-level differences, on verified answers, and on one tool for both databases.

## Development

See [CLAUDE.md](CLAUDE.md) for the working rules and [SECURITY.md](SECURITY.md) for the threat model. MIT licensed.
