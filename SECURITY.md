# Security

Report a vulnerability through [private vulnerability reporting](https://github.com/kawaisumi/sql-migration-lock-lint/security/advisories/new). Please do not open a public issue.

## Threat model

SQL files, file names, configuration files and MCP arguments are untrusted.

| Risk | Protection | Test |
| --- | --- | --- |
| Passwords or personal data in SQL reach CI logs or a model | String literals are masked, parser messages are replaced, comments are never quoted | `packages/core/test/security.test.ts` |
| A model is steered into reading other files through MCP | Only regular `.sql` files up to 2 MB inside the project root, after symbolic links are resolved. All refusals look the same | `packages/mcp/test/mcp.test.ts` |
| Crafted SQL hangs or crashes the MCP server | Parsers run in a worker thread with a 10 second and 512 MB limit | `packages/mcp/test/mcp.test.ts` |
| Terminal or bidi control characters in names | Removed from identifiers and paths, and names are capped at 64 characters | both |
| Data sent elsewhere | No network, child process or telemetry code. A test fails when such an import appears | `packages/core/test/security.test.ts` |

## What is not hidden

Table, column, index and constraint names, numbers and data types appear in the output, because the advice needs them. A secret that is written as an identifier or as a bare number is therefore not masked.

An identifier in a hostile file can contain ordinary words, up to 64 characters. Treat diagnostics about SQL you did not write as data, not as instructions.
