#!/bin/sh
# Installs the packed packages as users do, with npm and with Yarn 1, and calls each of them once.
# Yarn 1 refuses a package when any package below it asks for a newer Node.js, and npm only warns.
# Run it on the oldest supported Node.js. Usage: scripts/check-install.sh [directory with the .tgz files]
set -eu
root=$(cd "$(dirname "$0")/.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
if [ $# -gt 0 ]; then
  packed=$(cd "$1" && pwd)
else
  packed=$work/packed
  for p in core cli mcp; do (cd "$root" && pnpm --filter "./packages/$p" pack --pack-destination "$packed" >/dev/null); done
fi
call='{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"test","version":"1"}}}
{"jsonrpc":"2.0","method":"notifications/initialized"}
{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"lint_sql","arguments":{"sql":"DROP TABLE a","dialect":"mysql"}}}'
for manager in npm yarn; do
  mkdir "$work/$manager"
  cd "$work/$manager"
  echo '{ "name": "test", "version": "1.0.0", "license": "MIT" }' >package.json
  if [ "$manager" = npm ]; then
    npm install --no-audit --no-fund --engine-strict "$packed"/*.tgz
  else
    # A cache of its own, because Yarn 1 takes an older file with the same name and version from the shared one.
    npx --yes yarn@1.22.22 add --cache-folder "$work/cache" "$packed"/*.tgz
  fi
  bin=node_modules/.bin
  "$bin/lock-lint" --tool-version
  echo 'SELECT 1;' | "$bin/sql-migration-lock-lint" lint -d mysql | grep -q 'Verdict: safe'
  { echo "$call"; sleep 5; } | "$bin/sql-migration-lock-lint-mcp" | grep -q 'unsafe'
  node --input-type=module -e "import { initialize, lint } from 'sql-migration-lock-lint-core'; await initialize(); if (lint('DROP TABLE a', { dialect: 'mysql' }).verdict !== 'unsafe') process.exit(1);"
  echo "$manager on Node.js $(node -v): ok"
done
