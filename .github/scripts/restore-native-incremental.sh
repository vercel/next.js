#!/usr/bin/env bash
set -euo pipefail

# The first parent of the PR merge commit is the base. Avoid transferring a
# large archive for JS-only PRs, which normally hit the native Turbo cache.
if git diff --quiet HEAD^1 HEAD -- crates turbopack/crates .cargo Cargo.toml Cargo.lock rust-toolchain.toml; then
  echo 'No Rust changes; skipping incremental restore'
  exit 0
fi

# Resolve the producer by workflow AND push ref, not by artifact name alone.
# A PR (including another run of this PR) can never provide the seed.
run=$(gh api 'repos/vercel/next.js/actions/workflows/native-incremental.yml/runs?branch=canary&event=push&status=success&per_page=1' \
  --jq '.workflow_runs[] | select(.head_repository.full_name == "vercel/next.js" and .head_branch == "canary" and .event == "push" and .conclusion == "success") | .id')
if [[ ! $run =~ ^[0-9]+$ ]]; then
  echo 'No successful canary seed yet'
  exit 0
fi

echo "Restoring native incremental state from canary run $run"
tmp=$(mktemp -d "$RUNNER_TEMP/native-restore.XXXXXXXX")
trap 'rm -rf "$tmp"' EXIT
gh run download "$run" --repo vercel/next.js --name "$SEED_NAME" --dir "$tmp"
mkdir "$tmp/state"
tar --zstd -xf "$tmp/native.tar.zst" -C "$tmp/state"
# Publish only a complete restore. On any failure the normal build proceeds.
mv "$tmp/state" "$RUNNER_TEMP/native-incremental"
echo "Restored canary seed in ${SECONDS}s"
