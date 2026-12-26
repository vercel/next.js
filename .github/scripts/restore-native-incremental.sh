#!/usr/bin/env bash
set -euo pipefail

report() { echo "Native seed: $*" | tee -a "$GITHUB_STEP_SUMMARY"; }

# The first parent of the PR merge commit is the base.
changed_files=$(git diff --name-only HEAD^1 HEAD -- crates turbopack/crates .cargo Cargo.toml Cargo.lock rust-toolchain.toml)
if [[ -z $changed_files ]]; then
  report 'skipped (no Rust changes)'
  exit 0
fi

mapfile -t all_crates < <(bash .github/scripts/native-incremental.sh --crates)
mapfile -t dirty_crates < <(
  printf '%s\n' "$changed_files" |
    python3 .github/scripts/download-native-seed.py dirty-crates --crates "${all_crates[@]}"
)
if [[ ${#dirty_crates[@]} -eq 0 ]]; then
  report 'skipped (no seeded crates affected)'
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
match=$(gh api "repos/$repo/actions/artifacts?name=$SEED_NAME&per_page=100" |
  jq -r --arg name "$SEED_NAME" --argjson runs "$runs" '
    ([.artifacts[] | select(.name == $name and .expired == false)] | reverse
      | map({(.workflow_run.id | tostring): .id}) | add // {}) as $by_run
    | first($runs[] | select($by_run[tostring] != null) | "\(.)\t\($by_run[tostring])") // empty')
if [[ -z $match ]]; then
  report "miss (no compatible unexpired seed in recent canary runs, ${SECONDS}s)"
  exit 0
fi
IFS=$'\t' read -r run artifact_id <<< "$match"
if [[ ! $run =~ ^[0-9]+$ || ! $artifact_id =~ ^[0-9]+$ ]]; then
  report "miss (unexpected seed metadata, ${SECONDS}s)"
  exit 0
fi

phase=download
tmp=$(mktemp -d "$RUNNER_TEMP/native-restore.XXXXXXXX")
trap 'rm -rf "$tmp"' EXIT
mkdir "$tmp/state"

# Resolve the signed Azure Blob URL without forwarding GH_TOKEN to the redirect.
redirect=$(curl -sS -o /dev/null -w '%{http_code}\t%{redirect_url}' \
  -H "Authorization: Bearer $GH_TOKEN" \
  -H 'Accept: application/vnd.github+json' \
  -H 'X-GitHub-Api-Version: 2022-11-28' \
  "https://api.github.com/repos/$repo/actions/artifacts/$artifact_id/zip") || redirect=''
IFS=$'\t' read -r http_code blob_url <<< "$redirect"

if [[ $http_code == 302 && $blob_url == https://* ]] &&
  stats=$(python3 .github/scripts/download-native-seed.py download \
    --url "$blob_url" \
    --dest "$tmp/state" \
    --tmp "$tmp" \
    --workers 16 \
    --chunk-mb 16 \
    --crates "${dirty_crates[@]}"); then
  IFS=$'\t' read -r mode bytes dl_ms extract_tail_ms <<< "$(
    jq -r '[.mode, .bytes, .download_ms, .extract_tail_ms] | @tsv' <<< "$stats"
  )"
  report "canary run $run ($mode), ${#dirty_crates[@]}/${#all_crates[@]} crates, $((bytes / 1048576)) MiB in ${dl_ms}ms ($((bytes * 1000 / 1048576 / (dl_ms + 1))) MiB/s), +${extract_tail_ms}ms extract tail"
else
  echo '::warning::Parallel seed range download unavailable; falling back to gh run download' >&2
  rm -rf "$tmp/state" "$tmp/dl"
  mkdir -p "$tmp/state"
  start=$(date +%s%3N)
  gh run download "$run" --repo "$repo" --name "$SEED_NAME" --dir "$tmp/dl"
  dl_ms=$(( $(date +%s%3N) - start ))
  phase=extraction
  start=$(date +%s%3N)
  bytes=0
  if [[ -f "$tmp/dl/native.tar.zst" ]]; then
    bytes=$(stat -c %s "$tmp/dl/native.tar.zst")
    tar --zstd -xf "$tmp/dl/native.tar.zst" -C "$tmp/state"
    for dir in "$tmp/state"/*; do
      base=$(basename "$dir")
      if [[ " ${dirty_crates[*]} " != *" $base "* ]]; then
        rm -rf "$dir"
      fi
    done
  else
    pids=()
    for crate in "${dirty_crates[@]}"; do
      archive="$tmp/dl/$crate.tar.zst"
      bytes=$((bytes + $(stat -c %s "$archive")))
      (zstd -d -q -c "$archive" | tar -xf - -C "$tmp/state") &
      pids+=($!)
    done
    for pid in "${pids[@]}"; do wait "$pid"; done
  fi
  report "canary run $run (fallback), ${#dirty_crates[@]}/${#all_crates[@]} crates, $((bytes / 1048576)) MiB in ${dl_ms}ms, extracted in $(( $(date +%s%3N) - start ))ms"
fi

phase=validation
bash .github/scripts/native-incremental.sh --validate "$tmp/state" "${dirty_crates[@]}"
# Publish only a complete restore. On any failure the normal build proceeds.
mv "$tmp/state" "$RUNNER_TEMP/native-incremental"
report "hit (${#dirty_crates[@]}/${#all_crates[@]} crates), ${SECONDS}s total"
