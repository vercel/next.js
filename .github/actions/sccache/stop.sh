#!/usr/bin/env bash

export PATH="${CARGO_HOME:-$HOME/.cargo}/bin:${PATH}"

if ! command -v sccache >/dev/null 2>&1; then
  exit 0
fi

echo "=== sccache stats ==="
sccache --show-stats || true
sccache --stop-server 2>/dev/null || true

LOG="${RUNNER_TEMP:-/tmp}/sccache-error.log"
if [ -s "$LOG" ]; then
  echo "=== sccache error log (last 30 lines) ==="
  tail -n 30 "$LOG"
fi
