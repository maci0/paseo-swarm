#!/usr/bin/env bash
# Typecheck entry point (`bun run typecheck`). A fresh clone before
# `bun install` otherwise fails with a bare `tsc: command not found`
# (exit 127) that does not name the missing install step, unlike the gate
# in scripts/check.sh. Refuse with the documented install command named.
set -euo pipefail
if [ ! -x node_modules/.bin/tsc ]; then
  echo 'typecheck: dependencies not installed (node_modules/.bin/tsc missing) — run: bun install --frozen-lockfile --ignore-scripts' >&2
  exit 1
fi
exec node_modules/.bin/tsc --noEmit
