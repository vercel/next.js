# Using Storm in `vercel/next.js` (Agent Guide)

This repository includes [Storm](https://storm.playground-vercel.tools/) (`storm.config.mts`, `@cnc-tools/storm-sdk`) for offloading heavy builds and Next.js test runs to 32-vCPU cloud runner sandboxes directly from a local checkout, including uncommitted edits.

## Prerequisites and Fallback

Storm is distributed through Vercel's internal binary manager, `bin` ([bin.vercel.tools](https://bin.vercel.tools)). For Vercel team members setting up Storm locally:

1. Authenticate with `vercel login` using an account with access to the Storm project configured in `storm.config.mts`.
2. If you don't have `bin` installed yet, run:

   ```sh
   pnpx @vercel/setup-bin
   ```

   This installs `bin` and `binx` into `~/.bin-manager/bin` (ensure `~/.bin-manager/bin` is on your `PATH`).

3. Install `storm` via `bin` so `storm` is on `PATH`:

   ```sh
   bin install storm
   ```

4. Verify `storm` availability and credentials once per session before using Storm:

   ```sh
   command -v storm >/dev/null && storm doctor
   ```

- **Fallback:** If `storm` is not installed or `storm doctor` fails (for example, external contributors or environments without Vercel team access), do not attempt interactive logins or fail the task—fall back to the standard local build and test commands in the root `AGENTS.md` (`pnpm --filter=next dev`, `pnpm build-all`, `pnpm test-dev-turbo`, etc.).

## 1. Load Storm's embedded CLI skills first

Before invoking Storm in a session, inspect and load the skills embedded in the CLI so you use current flags, output readers, and workflows rather than guessing:

```sh
storm skills list
storm skills get overview
```

Load task-specific skills as needed:

- `storm skills get read-run-output` — inspect run summaries, failures, step logs, and command logs.
- `storm skills get plan-runs` — inspect planned runs (`--plan-only`) and rerun subsets.
- `storm skills get optimize-builds` — diagnose slow sandbox `install` or `build` steps.
- `storm skills get feedback` — format and submit structured feedback on Storm itself.

## 2. Decide when to run locally vs. in Storm

Use judgment — do not default to blanket Storm runs when local execution is faster:

- **Keep local:** fast unit tests (`pnpm test-unit`) and narrow single-file JS checks (`pnpm test-dev-turbo <file>`) when a local `pnpm --filter=next dev` watch build is already warm and avoids sandbox startup overhead.
- **Use Storm selectively:**
  - Rust/Turbopack edits (uses warm 32-vCPU Cargo `target/` + `sccache` snapshots instead of slow local native builds).
  - Running multiple isolated e2e, development, or production test files in parallel (`--sandboxes <N>`, up to 32).
  - Running broad `--test-pattern` slices or heavy isolated suites that saturate local CPU.

## 3. Direct CLI latitude

You have latitude to invoke either the Next.js wrapper (`pnpm test-storm`) or `storm` directly depending on the task:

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
- **Direct `storm` CLI (`storm ...`):**
  - Run arbitrary commands in the 32-vCPU sandbox (for example, `cargo nextest` or targeted diagnostic scripts) with `storm exec -- <command>`.
  - Inspect past runs and build/command logs with `storm runs list`, `storm runs show <run-id> --json`, and `storm runs logs <run-id> [--step build|command]`.
  - Check or build snapshots with `storm snapshots list --shared` and `pnpm storm:build-snapshot`.

## 4. Provide structured feedback on Storm

After finishing or unblocking a task in which you used Storm, run a brief end-of-task retrospective on any friction with `storm` itself (navigation, confusing errors, missing `--json` fields, broken `next` steps, or skill/help gaps — not failures in Next.js tests):

1. Load the retrospective format:
   ```sh
   storm skills get feedback
   ```
2. Preview each distinct root cause with `--dry-run` (ensuring no secrets or confidential snippets are included) and submit once with:
   ```sh
   storm feedback "<message>" --dry-run
   storm feedback "<message>"
   ```
3. If Storm worked cleanly with no actionable friction, skip submitting feedback.
