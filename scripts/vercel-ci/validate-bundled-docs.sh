#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"

node test/unit/bundled-docs-check-links.mjs packages/next/dist/docs

NEXT_TEST_BUNDLED_DOCS_DIR="$REPO_ROOT/packages/next/dist/docs" \
  exec pnpm exec jest \
    --config='{"rootDir":"test/unit","transform":{}}' \
    --runInBand \
    --runTestsByPath \
    test/unit/bundled-docs-markdown.test.js \
    test/unit/bundled-docs-links.test.js
