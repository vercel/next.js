#!/usr/bin/env bash

# Run `test/e2e/app-dir/cache-components-errors/update-snapshots.sh` from the
# root of the monorepo to update the snapshots of the cache components errors
# test suite.

set -xeuo pipefail

SCRIPT_DIR=$(dirname "${BASH_SOURCE[0]-$0}")
# The `.partial-prefetching.` variants execute the same inline-snapshot call
# sites in the shared `*.util.ts` files, so update only the default variants.
COMMON_TESTS=(
  "$SCRIPT_DIR/sync-io-time-and-random.test.ts"
)
STANDARD_TESTS=(
  "${COMMON_TESTS[@]}"
  "$SCRIPT_DIR/error-attribution.test.ts"
  "$SCRIPT_DIR/sync-dynamic.test.ts"
  "$SCRIPT_DIR/metadata-and-viewport.test.ts"
  "$SCRIPT_DIR/use-cache.test.ts"
  "$SCRIPT_DIR/use-cache-lifetimes.test.ts"
  "$SCRIPT_DIR/use-cache-diagnostics.test.ts"
  "$SCRIPT_DIR/sync-io-node-crypto.test.ts"
)
DEBUG_TESTS=(
  "${COMMON_TESTS[@]}"
  "$SCRIPT_DIR/error-attribution.debug-prerender.test.ts"
  "$SCRIPT_DIR/sync-dynamic.debug-prerender.test.ts"
  "$SCRIPT_DIR/metadata-and-viewport.debug-prerender.test.ts"
  "$SCRIPT_DIR/use-cache.debug-prerender.test.ts"
  "$SCRIPT_DIR/use-cache-lifetimes.debug-prerender.test.ts"
  "$SCRIPT_DIR/use-cache-diagnostics.debug-prerender.test.ts"
  "$SCRIPT_DIR/sync-io-node-crypto.debug-prerender.test.ts"
)
DEV=false
START=false

# Parse CLI flags
for arg in "$@"; do
  case "$arg" in
    --dev)   DEV=true ;;
    --start) START=true ;;
    *)       echo "Unknown option: $arg"; exit 1 ;;
  esac
done

# If no flags are provided, update all snapshots.
if [ "$DEV" = false ] && [ "$START" = false ]; then
  DEV=true
  START=true
fi

# Update `next dev` snapshots for both Turbopack and Webpack.
if [ "$DEV" = true ]; then
  pnpm test-dev "${STANDARD_TESTS[@]}" "$SCRIPT_DIR/sync-dynamic-request.test.ts" --projects jest.config.* -u
fi

# The `next start` snapshots can't be created for both prerender modes at the
# same time because of an issue in the typescript plugin for prettier.
if [ "$START" = true ]; then
  NEXT_TEST_DEBUG_PRERENDER=false pnpm test-start "${STANDARD_TESTS[@]}" --projects jest.config.* -u
  NEXT_TEST_DEBUG_PRERENDER=true  pnpm test-start "${DEBUG_TESTS[@]}" --projects jest.config.* -u
fi
