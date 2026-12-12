#!/usr/bin/env bash
set -euo pipefail

TARGET="${1:-all}"
case "$TARGET" in
  firefox|safari|all) ;;
  *)
    echo "Usage: $0 [firefox|safari|all]" >&2
    exit 1
    ;;
esac

export IS_TURBOPACK_TEST=1

run_firefox() {
  # Give each worker 4 dedicated CPUs on 16-vCPU runners (NEXT_TEST_WORKER_CPUS=4).
  TEST_CONCURRENCY=3 TURBOPACK_BUILD=1 NEXT_TEST_MODE=start BROWSER_NAME=firefox node run-tests.js \
    test/production/pages-dir/production/test/index.test.ts \
    test/production/pages-dir/production/test/navigation.test.ts \
    test/production/chunk-load-failure/chunk-load-failure.test.ts \
    test/e2e/app-dir/refresh-interrupted-by-document-navigation/refresh-interrupted-by-document-navigation.test.ts

  TEST_CONCURRENCY=2 TURBOPACK_DEV=1 NEXT_TEST_MODE=dev BROWSER_NAME=firefox node run-tests.js \
    test/e2e/app-dir/scss/hmr-module/hmr-module.test.ts \
    test/e2e/app-dir/bfcache-regression/bfcache-regression.test.ts
}

run_safari() {
  TEST_CONCURRENCY=2 TURBOPACK_DEV=1 NEXT_TEST_MODE=dev BROWSER_NAME=safari node run-tests.js \
    test/e2e/app-dir/scss/hmr-module/hmr-module.test.ts \
    test/e2e/app-dir/bfcache-regression/bfcache-regression.test.ts

  TEST_CONCURRENCY=4 TURBOPACK_BUILD=1 NEXT_TEST_MODE=start BROWSER_NAME=safari node run-tests.js \
    test/production/pages-dir/production/test/index.test.ts \
    test/production/pages-dir/production/test/navigation.test.ts \
    test/production/chunk-load-failure/chunk-load-failure.test.ts \
    test/e2e/basepath/basepath.test.ts \
    test/e2e/basepath/error-pages.test.ts \
    test/e2e/app-dir/refresh-interrupted-by-document-navigation/refresh-interrupted-by-document-navigation.test.ts

  TEST_CONCURRENCY=1 TURBOPACK_BUILD=1 NEXT_TEST_MODE=start BROWSER_NAME=safari DEVICE_NAME='iPhone XR' node run-tests.js \
    test/production/prerender-prefetch/index.test.ts
}

case "$TARGET" in
  firefox)
    run_firefox
    ;;
  safari)
    run_safari
    ;;
  all)
    run_firefox
    run_safari
    ;;
esac
