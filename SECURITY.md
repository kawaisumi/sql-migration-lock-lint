# Security

Report a vulnerability through [private vulnerability reporting](https://github.com/kawaisumi/sql-migration-lock-lint/security/advisories/new). Please do not open a public issue.

## Threat model

SQL files, file names, configuration files and MCP arguments are untrusted.

| Risk | Protection | Test |
| --- | --- | --- |
| Passwords or personal data in SQL reach CI logs or a model | String literals are left out, parser messages are replaced, comments are never quoted | `packages/core/test/security.test.ts` |
| A model is steered into reading other files through MCP | Only regular `.sql` files and the `ops.json` of Prisma 8 up to 2 MB, `.locklintrc.json` in the root, and directories, inside the project root, after symbolic links are resolved. All refusals look the same | `packages/mcp/test/mcp.test.ts` |
| Crafted SQL hangs or crashes the CLI or the MCP server | Parsers run in a worker thread with a time limit (CLI 60 seconds per file and 5 minutes in all, MCP 10 seconds per file) and a limit for the JavaScript heap (MCP 512 MB, CLI 2 GB). The MySQL parser also has a budget of steps, because small nested statements can take it exponential time. Buffers and WebAssembly memory come on top | `packages/core/test/regressions.test.ts`, `packages/mcp/test/mcp.test.ts` |
| Dangerous SQL is written so that the linter misreads it | Version comments, `sql_mode`, `standard_conforming_strings`, character sets, delimiters, special spaces and always-true conditions are read as the server reads them, or reported as `PARSE_ERROR`. Only values that are known to be harmless pass | `fixtures/regressions`, `packages/core/test/regressions.test.ts` |
| A name in the SQL becomes a part of a command that somebody pastes into a shell | Only plain names are put into `gh-ost` hints. Others are replaced with `<table>` | `packages/core/test/regressions.test.ts` |
| A pipe, a device or a huge file as input or configuration | Only regular files are read, with a size limit. Symbolic links that are not followed are reported | `packages/cli/test/cli.test.ts` |
| Terminal or bidi control characters in names | Removed from identifiers and paths, and names are capped at 64 characters | both |
| A project that is only being checked gets to run code | Prisma and Drizzle are recognized by their generated files. Configuration files in TypeScript or JavaScript are never loaded, and names in a Drizzle journal are only compared with files that are there | `packages/core/test/project.test.ts` |
| Data sent elsewhere | No network, child process or telemetry code. A test fails when such an import appears | `packages/core/test/security.test.ts` |

`safe` is meant for ordinary migrations. The linter reports the tricks it knows, but it is no barrier against SQL that was written to deceive it.

## What is not hidden

Table, column, index and constraint names, numbers and data types appear in the output, because the advice needs them. A secret that is written as an identifier or as a bare number is therefore visible.

An identifier in a hostile file can contain ordinary words, up to 64 characters. Treat diagnostics about SQL you did not write as data, not as instructions.
