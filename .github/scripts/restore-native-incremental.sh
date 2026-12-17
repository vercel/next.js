#!/usr/bin/env bash
set -euo pipefail

report() { echo "Native seed: $*" | tee -a "$GITHUB_STEP_SUMMARY"; }

# The first parent of the PR merge commit is the base.
if git diff --quiet HEAD^1 HEAD -- crates turbopack/crates .cargo Cargo.toml Cargo.lock rust-toolchain.toml; then
  report 'skipped (no Rust changes)'
  exit 0
fi

# Intersect two metadata queries instead of probing/downloading each archive.
# Only the dedicated workflow's successful canary pushes can supply a seed.
phase=lookup
trap 'report "$phase failed after ${SECONDS}s"' ERR
repo=vercel/next.js
runs=$(gh api "repos/$repo/actions/workflows/native-incremental.yml/runs?branch=canary&event=push&status=success&per_page=20" |
  jq '[.workflow_runs[] | select(.head_repository.full_name == "vercel/next.js" and .head_branch == "canary" and .event == "push" and .conclusion == "success") | .id]')
if [[ $runs == '[]' ]]; then
  report 'miss (no successful canary pushes)'
  exit 0
fi
run=$(gh api "repos/$repo/actions/artifacts?name=$SEED_NAME&per_page=100" |
  jq -r --arg name "$SEED_NAME" --argjson runs "$runs" '
    [.artifacts[] | select(.name == $name and .expired == false) | .workflow_run.id] as $ids
    | first($runs[] | select(. as $id | $ids | index($id))) // empty')
if [[ ! $run =~ ^[0-9]+$ ]]; then
  report "miss (no compatible unexpired seed in recent canary runs, ${SECONDS}s)"
  exit 0
fi

phase=download
tmp=$(mktemp -d "$RUNNER_TEMP/native-restore.XXXXXXXX")
trap 'rm -rf "$tmp"' EXIT
start=$(date +%s%3N)
gh run download "$run" --repo "$repo" --name "$SEED_NAME" --dir "$tmp"
ms=$(( $(date +%s%3N) - start ))
bytes=$(stat -c %s "$tmp/native.tar.zst")
report "canary run $run, $((bytes / 1048576)) MiB in ${ms}ms ($((bytes * 1000 / 1048576 / (ms + 1))) MiB/s)"
phase=extraction
start=$(date +%s%3N)
mkdir "$tmp/state"
tar --zstd -xf "$tmp/native.tar.zst" -C "$tmp/state"
bash .github/scripts/native-incremental.sh --validate "$tmp/state"
# Publish only a complete restore. On any failure the normal build proceeds.
mv "$tmp/state" "$RUNNER_TEMP/native-incremental"
report "hit, extracted in $(( $(date +%s%3N) - start ))ms, ${SECONDS}s total"
