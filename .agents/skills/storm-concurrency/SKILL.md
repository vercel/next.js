---
name: storm-concurrency
description: >
  Use Storm test traces and sandbox CPU and memory samples to tune Next.js test
  concurrency. Use when comparing sandbox counts, investigating idle workers or
  slow shards, or changing TEST_CONCURRENCY in storm.config.mts. Covers
  scripts/storm/test.mjs, run-tests.js, and the Storm CLI run exports.
---

# Storm test concurrency

Use this skill to measure test file parallelism and find out whether changing
sandbox count or in-sandbox concurrency will reduce test time.

## Set up the comparison

1. Identify the actual command and the setting that controls its concurrency.
   - `pnpm test-storm --sandboxes N` shards files across sandboxes via
     `scripts/storm/test.mjs` and `scripts/storm/run-tests.mjs`.
   - `storm.config.mts` sets `TEST_CONCURRENCY` for `run-tests.js`, which
     uses it to schedule concurrent test file processes. Each process runs
     Jest with `--runInBand`. To change the limit, use an experiment config
     with `pnpm test-storm --config <path>`.
   - A direct `storm test` invocation of Jest uses Jest's worker options.
     Check for `--runInBand` and `--maxWorkers` in the recorded command.
2. Keep the selected files, bundler, mode, revision, vCPU count, warm snapshot
   and timings input fixed. Change one concurrency setting at a time. Choose
   enough files per shard to exercise the in-sandbox limit under test. Use an
   explicit file list or a stable path filter for a subset.
3. Review the plan before running. For example, compare 7 and 32 sandboxes for
   Turbopack dev e2e tests. Use `--mode start` for a separate production
   comparison. Remove `--plan-only` to run each plan and save its run ID.
   `--require-snapshot` makes a snapshot miss fail before benchmarking.

```sh
for sandboxes in 7 32
do
  pnpm test-storm --plan-only --require-snapshot --sandboxes "$sandboxes" \
    --mode dev --bundler turbo --type e2e
done
```

## Export the trace and resource series

For an uploaded run, use the same run ID in both commands. For a locally
recorded run, omit `--remote`. To inspect a single sandbox or phase, use
`--sandbox 0` or `--phase command` with `runs resources`. Keep the unfiltered
series when calculating CPU intervals across phase boundaries.

```sh
run_id='replace-with-run-id'
storm runs show "$run_id" --remote --json > "$run_id.trace.json"
storm runs resources "$run_id" --remote --series --json > "$run_id.resources.json"
```

- In the remote trace, `phases[]` uses `startOffsetMs` and `ms` and
  `fileSpans[]` uses `startOffsetMs` and `durationMs` on the run clock.
  Join by `sandboxIdx`. Use `parentPhase` to inspect setup inside `command`
  where recorded. Older CLI versions may omit the precise trace fields.
  Use a CLI with trace export support or fetch the authenticated
  `GET /api/v1/runs/<id>` response from the configured Storm server, where the
  trace is under `run`.
- In the local trace, use `sandboxEntries[].sandbox` for the index, the
  `command` row in `timeline.rows[]` for command bounds, and
  `workers[].files` and `setups` for worker spans. For the top-level view,
  use `timeline` and `workers`. Convert each `startMs` and `endMs` to the
  run clock by adding `Date.parse(timeline.startedAt) - Date.parse(startedAt)`,
  where the second timestamp is from the run.
- In the resource export, join `sandboxes[].sandbox` to the trace's
  `sandboxIdx`. Use each sample's `runOffsetMs`, or calculate it as
  `t - Date.parse(trace.startedAt)` from its epoch timestamp `t`.
  `offsetMs` starts at the first resource sample on each sandbox.
- A CPU point covers the interval ending at that sample. The first point
  has no CPU interval. CPU percent uses all allocated vCPUs as 100%, so
  `cpuPct / 100 * summary.vcpus` gives busy core equivalents. Memory is
  the working set at the sample time, relative to `summary.memLimitBytes`.
  These are sandbox-wide measurements shared by overlapping files.

## Measure command use and file overlap

Run this with the two exports from an uploaded run. It reports the busiest
file concurrency, time around the file spans, and sampled command CPU and
memory for each sandbox. CPU peaks use intervals wholly inside `command`.
For a local run, convert the timeline and worker files to the run-relative
fields described above first.

```sh
node - "$run_id.trace.json" "$run_id.resources.json" <<'NODE'
const fs = require('node:fs')
const readJson = (path) => JSON.parse(fs.readFileSync(path, 'utf8'))
const traceDoc = readJson(process.argv[2])
const trace = traceDoc.run ?? traceDoc
const resources = readJson(process.argv[3])
const runStart = Date.parse(trace.startedAt)
const commands = trace.phases?.filter((span) => span.phase === 'command')

if (
  (trace.id ?? trace.runId) !== resources.runId ||
  !Number.isFinite(runStart)
) {
  throw new Error('Expected trace and resources for the same run')
}
if (!commands?.length || !trace.fileSpans?.length) {
  throw new Error('Missing command or file spans')
}

const offset = (sample) => sample.runOffsetMs ?? sample.t - runStart
const peak = (values) => (values.length ? Math.max(...values) : null)
const rows = commands
  .map(({ sandboxIdx, startOffsetMs: start, ms }) => {
    if (!Number.isFinite(start) || !Number.isFinite(ms)) {
      throw new Error(`Missing command timing for sandbox ${sandboxIdx}`)
    }
    const end = start + ms
    const files = trace.fileSpans.filter(
      (file) => file.sandboxIdx === sandboxIdx && file.durationMs > 0
    )
    const events = files
      .flatMap(({ startOffsetMs: at, durationMs }) => [
        [at, 1],
        [at + durationMs, -1],
      ])
      .sort(([a, deltaA], [b, deltaB]) => a - b || deltaA - deltaB)
    let active = 0
    let peakFiles = 0
    for (const [, delta] of events) {
      active += delta
      peakFiles = Math.max(peakFiles, active)
    }
    const resource = resources.sandboxes.find(
      (entry) => entry.sandbox === sandboxIdx
    )
    const samples = resource?.series ?? []
    const inCommand = (sample) =>
      offset(sample) >= start && offset(sample) < end
    const cpu = samples.filter(
      (sample, i) => i > 0 && inCommand(sample) && inCommand(samples[i - 1])
    )
    const memory = samples.filter(inCommand)
    const memLimit = resource?.summary?.memLimitBytes
    const peakMemoryPct = memLimit
      ? peak(memory.map((sample) => (100 * sample.workingSetBytes) / memLimit))
      : null

    return {
      sandbox: sandboxIdx,
      startMs: start,
      commandMs: ms,
      endMs: end,
      files: files.length,
      peakFiles,
      beforeFirstFileMs: events.length ? events[0][0] - start : null,
      afterLastFileMs: events.length ? end - events.at(-1)[0] : null,
      cpuIntervals: cpu.length,
      peakCpuPct: peak(cpu.map((sample) => sample.cpuPct)),
      memorySamples: memory.length,
      peakMemoryPct:
        peakMemoryPct === null ? null : Number(peakMemoryPct.toFixed(2)),
    }
  })
  .sort((a, b) => a.endMs - b.endMs)

console.table(rows)
console.log({
  fileSpans: trace.fileSpans.length,
  resourceSamples: resources.sandboxes.reduce(
    (count, entry) => count + (entry.series?.length ?? 0),
    0
  ),
  commandWindowMs:
    rows.at(-1).endMs - Math.min(...rows.map((row) => row.startMs)),
  finishSpreadMs: rows.at(-1).endMs - rows[0].endMs,
  startSkewBetweenFinishExtremesMs: rows.at(-1).startMs - rows[0].startMs,
})
NODE
```

## Interpret and verify

- For a slow sandbox, intersect file spans with each CPU interval to see
  which files were active. For memory, find the spans containing each
  sample timestamp. Check sample counts and treat gaps as missing observations.
  Roughly one-second sampling can miss short peaks. Usage during overlapping
  files reflects their combined load plus other sandbox processes.
- Compare command start, duration, and finish for the earliest and latest
  finishers. Inspect `test setup` and other command child spans for startup
  or teardown costs. When command durations are uneven, check for expensive
  files or uneven sharding and try the same timing map passed via
  `--timings-file` in both comparison runs.
- If most sandboxes reach the configured file limit while command CPU and
  memory have sustained headroom, try more concurrent files per sandbox.
  Check `saturatedSec`, `throttledMs`, `oomKillCount`, and the command phase's
  resource summary alongside the peaks. If pressure rises or throughput
  drops as overlap increases, try a lower in-sandbox limit or more shards
  in a separate comparison.
- Verify both runs passed with equivalent file coverage and report retries
  or skips that differ. Repeat promising settings to check variance.
  Report run IDs, sandbox count and vCPUs, effective file concurrency, the
  wall time from first command start to last command finish, the slowest
  command duration, and CPU and memory as a share of capacity. Report snapshot
  time separately from the measured run.

## Related skills

- `$run-tests` covers local test setup, file selection, and test failures.
  [Run Tests](../run-tests/SKILL.md)
