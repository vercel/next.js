# Adapter build-output benchmark

This app models nested App Router pages with partial prerender shells, Pages
Router ISR pages, route handlers, edge API routes, middleware and traced files.
It uses the **real adapter directly**, built from this workspace by default.

The App Router pages deliberately suspend and emit postponed shells. The added
ISR pages use `getStaticPaths` with blocking fallback and `getStaticProps` with
60-second revalidation to exercise file-backed prerender fallbacks **without
postponed state**, including the fallback-handling branch changed in PR #183.
Edge API routes use the Pages Router because App Router disallows `runtime` with
`cacheComponents` enabled.

## Running

From the repository root:

```sh
pnpm install --frozen-lockfile
pnpm --filter @next-community/adapter-vercel build
BENCHMARK_PAGES=8 BENCHMARK_ISR_PAGES=8 BENCHMARK_ROUTES=2 BENCHMARK_EDGE_ROUTES=2 BENCHMARK_VARIANTS=2 BENCHMARK_TRACED_FILES=8 pnpm --filter @next-community/adapter-benchmark benchmark
```

Omit the workload variables for a full mixed run:

| Variable                 | Default | Input being generated                      |
| ------------------------ | ------: | ------------------------------------------ |
| `BENCHMARK_PAGES`        |   1,149 | PPR page routes, multiplied by variants    |
| `BENCHMARK_ISR_PAGES`    |   1,149 | Total ISR pages, independent of variants   |
| `BENCHMARK_ROUTES`       |      37 | App route handlers, multiplied by variants |
| `BENCHMARK_EDGE_ROUTES`  |   2,377 | Edge API routes                            |
| `BENCHMARK_VARIANTS`     |       1 | App Router variants                        |
| `BENCHMARK_TRACED_FILES` |     280 | Additional files traced into each function |

**The default workload has intentionally expanded by 1,149 ISR pages.** Set
`BENCHMARK_ISR_PAGES=0` to recover the previous route workload. The generator
removes stale ISR routes when reducing or disabling the count. Counts must be
safe non-negative integers (`BENCHMARK_VARIANTS` remains positive).

To concentrate on a sizeable non-postponed fallback workload:

```sh
BENCHMARK_PAGES=0 BENCHMARK_ISR_PAGES=1149 BENCHMARK_ROUTES=0 BENCHMARK_EDGE_ROUTES=0 BENCHMARK_VARIANTS=1 BENCHMARK_TRACED_FILES=280 pnpm --filter @next-community/adapter-benchmark benchmark
```

The generator prints **input counts**, not output-entry counts. With pinned
Next.js 16.5.0-canary.56, verification observed one HTML and one JSON file-backed,
non-postponed prerender fallback per ISR page (1,149 of each in the full run).
Outputs per route depend on Next.js; do not assume this multiplier after updates.
These output counts are not logged automatically. Generated routes/files and
build outputs are ignored by Git.

## Timing output

The benchmark command runs the generator followed by `next build`. Next.js logs
include compilation (`Compiled successfully in …`) and static-generation
(`Generating static pages … in …`) durations, both before adapter output handling.

`Running onBuildComplete from Vercel` is a start marker, not an elapsed-time
measurement. There is no matching completion timer. The adapter does not print
per-handler durations, output counts, semaphore waits or summed per-output times.

Prefix the command with your shell's `time` for wall time of the generator and
full Next.js build, including adapter output handling. This excludes earlier
installation/adapter compilation and later deployment packing/uploading. Command
wall time is **not** adapter-hook time.

## Base/head comparisons

Use one fixed benchmark checkout and identical Node.js/pnpm/Next.js versions,
dependencies and workload settings. Build adapters once from exact commits in
separate worktrees, then select the **real adapter entry** directly with an
absolute `BENCHMARK_ADAPTER_PATH`. Keep its worktree/dependencies in place so
external imports resolve. For PR #183, for example:

```bash
git fetch origin 2c13d17c65ae38e7e95d7451a1ea061021cfd570
git fetch origin 6e43950b5d601ec0c79c18dfcdb70020a1a09766
git worktree add --detach ../benchmark-base 2c13d17c65ae38e7e95d7451a1ea061021cfd570
git worktree add --detach ../benchmark-head 6e43950b5d601ec0c79c18dfcdb70020a1a09766
(cd ../benchmark-base && pnpm install --frozen-lockfile && pnpm --filter @next-community/adapter-vercel build)
(cd ../benchmark-head && pnpm install --frozen-lockfile && pnpm --filter @next-community/adapter-vercel build)
BASE_ADAPTER="$(cd ../benchmark-base && pwd)/packages/adapter/dist/index.js"
HEAD_ADAPTER="$(cd ../benchmark-head && pwd)/packages/adapter/dist/index.js"
sha256sum "$BASE_ADAPTER" "$HEAD_ADAPTER"

export BENCHMARK_PAGES=8 BENCHMARK_ISR_PAGES=8 BENCHMARK_ROUTES=2
export BENCHMARK_EDGE_ROUTES=2 BENCHMARK_VARIANTS=2 BENCHMARK_TRACED_FILES=8
benchmark() {
  BENCHMARK_ADAPTER_PATH="$1" pnpm --filter @next-community/adapter-benchmark benchmark
}
benchmark "$BASE_ADAPTER" # discarded warm-up
benchmark "$HEAD_ADAPTER" # discarded warm-up
for adapter in "$BASE_ADAPTER" "$HEAD_ADAPTER" "$HEAD_ADAPTER" "$BASE_ADAPTER" "$BASE_ADAPTER" "$HEAD_ADAPTER"; do
  printf '\nAdapter: %s\n' "$adapter"
  time benchmark "$adapter"
done
```

This retains `.next` and OS caches while regenerating routes on each run.
Turbopack filesystem build caching is disabled; that does not make all caches
cold. Keep the same working directory/cache policy, avoid other builds during
measurement, record raw timings and compare repeated/interleaved results. Pin
all counts explicitly, particularly when comparing with the old default workload.
The small sequence checks the procedure, not a statistically reliable speedup.
