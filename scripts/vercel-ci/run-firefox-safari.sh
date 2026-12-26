#!/usr/bin/env bash
set -euo pipefail

# These all run without concurrency because they're heavier.
export TEST_CONCURRENCY=1
export IS_TURBOPACK_TEST=1

TURBOPACK_BUILD=1 NEXT_TEST_MODE=start BROWSER_NAME=firefox node run-tests.js \
  test/production/pages-dir/production/test/index.test.ts \
  test/production/pages-dir/production/test/navigation.test.ts \
  test/production/chunk-load-failure/chunk-load-failure.test.ts

TURBOPACK_DEV=1 NEXT_TEST_MODE=dev BROWSER_NAME=firefox node run-tests.js \
  test/e2e/app-dir/scss/hmr-module/hmr-module.test.ts \
  test/e2e/app-dir/bfcache-regression/bfcache-regression.test.ts

TURBOPACK_DEV=1 NEXT_TEST_MODE=dev BROWSER_NAME=safari node run-tests.js \
  test/e2e/app-dir/scss/hmr-module/hmr-module.test.ts \
  test/e2e/app-dir/bfcache-regression/bfcache-regression.test.ts

TURBOPACK_BUILD=1 NEXT_TEST_MODE=start BROWSER_NAME=safari node run-tests.js \
  test/production/pages-dir/production/test/index.test.ts \
  test/production/pages-dir/production/test/navigation.test.ts \
  test/production/chunk-load-failure/chunk-load-failure.test.ts \
  test/e2e/basepath/basepath.test.ts \
  test/e2e/basepath/error-pages.test.ts

TURBOPACK_BUILD=1 NEXT_TEST_MODE=start BROWSER_NAME=safari DEVICE_NAME='iPhone XR' exec node run-tests.js \
  test/production/prerender-prefetch/index.test.ts
