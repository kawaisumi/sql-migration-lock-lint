# sql-migration-lock-lint-mcp

Part of [sql-migration-lock-lint](https://github.com/kawaisumi/sql-migration-lock-lint), a version-aware SQL migration linter for MySQL 8 and PostgreSQL. See the repository for documentation.

## Who maintains it and how it is checked

This project is maintained by [kawaisumi](https://github.com/kawaisumi) and developed with help from Claude, an AI model by Anthropic. What stands behind its answers:

- **Real servers.** Scripts in [`verify/`](https://github.com/kawaisumi/sql-migration-lock-lint/tree/main/verify) run DDL on MySQL and PostgreSQL in Docker and compare locks, rewrites and accepted clauses with what the linter says. CI runs them on every change to `main` and every week.
- **Tests.** CI builds, type checks and tests on Node.js 20, 22 and 24.
- **Attack tests.** A separate AI agent tried to get a wrong `safe`, to crash or hang the tool and to make it leak text. What was fixed got a regression test.
- **Known limits** are listed under [Limits](https://github.com/kawaisumi/sql-migration-lock-lint#limits). This is not a security audit, and a `safe` verdict is not a go-ahead for production.
