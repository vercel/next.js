# Using Storm in `vercel/next.js` (Opt-In Agent Guide)

This repository includes [Storm](https://storm.playground-vercel.tools/) (`@cnc-tools/storm`, `storm.config.mts`) for offloading heavy builds and Next.js test runs to 32-vCPU cloud runner sandboxes directly from a local checkout, including uncommitted edits.

This guide is intentionally opt-in during evaluation. Point an agent to it directly in a prompt or add a pointer in a local, gitignored instruction file such as `CLAUDE.local.md`:

```markdown
Read and follow `scripts/storm/AGENT_GUIDE.md` when running builds or tests in `vercel/next.js`.
```

## Prerequisites

- Node `>=22.19.0` on the launch machine (required by `@cnc-tools/storm`).
- Run `pnpm install` and verify sandbox credentials with:

```sh
pnpm exec storm doctor
```

## 1. Load Storm's embedded CLI skills first

Before invoking Storm in a session, inspect and load the skills embedded in the CLI so you use current flags, output readers, and workflows rather than guessing:

```sh
pnpm exec storm skills list
pnpm exec storm skills get overview
```

Load task-specific skills as needed:

- `pnpm exec storm skills get read-run-output` — inspect run summaries, failures, step logs, and command logs.
- `pnpm exec storm skills get plan-runs` — inspect planned runs (`--plan-only`) and rerun subsets.
- `pnpm exec storm skills get optimize-builds` — diagnose slow sandbox `install` or `build` steps.
- `pnpm exec storm skills get feedback` — format and submit structured feedback on Storm itself.

## 2. Decide when to run locally vs. in Storm

Use judgment — do not default to blanket Storm runs when local execution is faster:

- **Keep local:** fast unit tests (`pnpm test-unit`) and narrow single-file JS checks (`pnpm test-dev-turbo <file>`) when a local `pnpm --filter=next dev` watch build is already warm and avoids sandbox startup overhead.
- **Use Storm selectively:**
  - Rust/Turbopack edits (uses warm 32-vCPU Cargo `target/` + `sccache` snapshots instead of slow local native builds).
  - Running multiple isolated e2e, development, or production test files in parallel (`--sandboxes <N>`, up to 32).
  - Running broad `--test-pattern` slices or heavy isolated suites that saturate local CPU.

## 3. Direct CLI latitude

You have latitude to invoke either the Next.js wrapper (`pnpm test-storm`) or `pnpm exec storm` directly depending on the task:

- **Next.js test wrapper (`pnpm test-storm`):**
  - Always scope runs with explicit test file/directory paths, `--test-pattern`, or `--type` and a bounded `--sandboxes <N>` count rather than running blanket suite-wide runs by default.
  - Use `--plan-only` to verify sandbox fan-out before launching large runs.
  - Common flags: `--mode <dev|start>` (repeatable, e.g. `--mode dev --mode start` to run both in one sandbox build), `--bundler <turbo|webpack|rspack>`, `--experimental`, `--show-output`, `--show-failures`, `--keep-sandbox <dur>`.
  - Examples:
    ```sh
    pnpm test-storm --plan-only --sandboxes 4 --test-pattern "^test/e2e/filesystem-cache/"
    pnpm test-storm --sandboxes 4 --show-failures --test-pattern "^test/e2e/filesystem-cache/"
    pnpm test-storm --show-output --show-failures test/e2e/app-dir/no-duplicate-headers-next-config/no-duplicate-headers-next-config.test.ts
    ```
- **Direct `storm` CLI (`pnpm exec storm ...`):**
  - Run arbitrary commands in the 32-vCPU sandbox (for example, `cargo nextest` or targeted diagnostic scripts) with `pnpm exec storm exec -- <command>`.
  - Inspect past runs and build/command logs with `pnpm exec storm runs list`, `pnpm exec storm runs show <run-id> --json`, and `pnpm exec storm runs logs <run-id> [--step build|command]`.
  - Check or build snapshots with `pnpm exec storm snapshots list` and `pnpm storm:build-snapshot`.

## 4. Provide structured feedback on Storm

After finishing or unblocking a task in which you used Storm, run a brief end-of-task retrospective on any friction with `storm` itself (navigation, confusing errors, missing `--json` fields, broken `next` steps, or skill/help gaps — not failures in Next.js tests):

1. Load the retrospective format:
   ```sh
   pnpm exec storm skills get feedback
   ```
2. Preview each distinct root cause with `--dry-run` (ensuring no secrets or confidential snippets are included) and submit once with:
   ```sh
   pnpm exec storm feedback "<message>" --dry-run
   pnpm exec storm feedback "<message>"
   ```
3. If Storm worked cleanly with no actionable friction, skip submitting feedback.
