#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"

export CI="${CI:-true}"
export NEXT_TELEMETRY_DISABLED=1
export BASELINE_BROWSER_MAPPING_IGNORE_OLD_DATA=1

rm -f test-timings.json
if [ -n "${KV_REST_API_URL:-}" ] && [ -n "${KV_REST_API_TOKEN:-}" ]; then
  SNAPSHOT_ID="${VERCEL_CI_TIMINGS_SNAPSHOT_ID:-$(git rev-parse HEAD 2>/dev/null || true)}"
  ARGS=(run-tests.js --timings --write-timings -g 1/1)
  if [ -n "$SNAPSHOT_ID" ]; then
    ARGS+=(--timings-snapshot-key "test-timings-snapshot:v2:${SNAPSHOT_ID}")
  fi
  node "${ARGS[@]}"
  if [ ! -f test-timings.json ]; then
    echo "Failed to fetch timings from KV while credentials are configured" >&2
    exit 1
  fi
else
  echo "KV_REST_API_URL/KV_REST_API_TOKEN not set; writing empty test-timings.json"
  echo '{}' > test-timings.json
fi
