---
name: pr-status-triage
description: >
  Check the status of an existing Next.js PR, investigate failing or flaky CI
  checks (with `scripts/pr-status.js` or by reading PR and canary CI directly),
  or address existing GitHub review comments and unresolved threads.
metadata:
  internal: true
---

# PR Status Triage

Use this skill when the user asks about PR status, CI failures, or review comments in the Next.js monorepo.

## Workflow

Start by fetching data to answer the user's query. For a status-only request,
report what you found. Rerun jobs or reply to review threads only when handling
a request to do that work, subject to the
[GitHub comment policy](../../../AGENTS.md#github-issues-comments-and-discussions).

- For a targeted question about specific review comments, run `node scripts/pr-status.js [PR] --comments-only`. This skips all Actions run, job, log, and flaky-test requests.
- For CI status or general triage, run `node scripts/pr-status.js [PR]` (no `--wait`) to snapshot the current state, then start triaging immediately from the jobs that have already finished. Re-fetch on demand as more results land instead of waiting for the whole workflow to complete.
- Use `--wait` only when the final run state itself is what you need: confirming an all-green run before handing back, or picking up results after retriggering failed jobs.

Then:

1. Read `scripts/pr-status/results/index.md`.
2. For a targeted review question, inspect the relevant `thread-{N}.md`, `review-{id}.md`, or `comment-{id}.md` files. For full triage, also analyze each `job-{id}.md` and review file for failures and feedback.
3. Prioritize blocking jobs first: build, lint, types, then test jobs.
4. Treat failures as real until disproven; check the "Known Flaky Tests" section before calling anything flaky. For base, step, attempt, and log details, use [ci-reading.md](./ci-reading.md).
5. Reproduce test failures locally with the same mode and environment as CI (e.g. dev or start, webpack or turbopack).
6. After addressing review comments, reply to the thread describing what was done, then resolve it. Use `reply-and-resolve-thread` to do both in one step, or use `reply-thread` + `resolve-thread` separately. See `scripts/pr-status/results/thread-N.md` files for ready-to-use commands.
7. When the only remaining failures are known flaky tests and no code changes are needed, wait for the workflow run to finish, then retrigger the failing CI jobs with `gh run rerun <run-id> --failed`. Then re-run the analysis with `--wait` to pick up the rerun results and go back to step 1. Repeat this loop up to 5 times.
8. Start fixing as results come in; do not wait for the whole workflow before beginning on failures that have already reported. A push, on the other hand, should wait for the workflow to complete.

## CI Analysis Tips

- Prioritize CI failures over review comments.
- Prioritize blocking jobs first: build, lint, types, then test jobs.
- Common fast checks:
  - `rust check / build` → Run `cargo fmt -- --check`, then `cargo fmt`
  - `lint / build` → Run `pnpm format-fix <file>` for formatting errors
  - test failures → Run the specific failing test path locally

Run tests in the mode (e.g.):

```bash
# Development mode with Turbopack
pnpm test-dev-turbo test/path/to/test.ts

# Production build and start with Webpack
pnpm test-start-webpack test/path/to/test.ts
```

## Quick Commands

```bash
node scripts/pr-status.js                  # current branch PR
node scripts/pr-status.js <number>         # specific PR
node scripts/pr-status.js [PR] --wait      # waits for the run to finish, then re-analyzes (final confirmation or after reruns)
node scripts/pr-status.js [PR] --comments-only  # reviews/comments only; skips CI jobs
node scripts/pr-status.js --skip-flaky-check  # skip flaky test detection
```

Thread interaction:

```bash
node scripts/pr-status.js reply-thread <threadNodeId> "<body>"           # reply to a review thread
node scripts/pr-status.js resolve-thread <threadNodeId>                  # resolve a review thread
node scripts/pr-status.js reply-and-resolve-thread <threadNodeId> "<body>"  # reply and resolve in one step
```

## References

- [workflow.md](./workflow.md) — prioritization, common failure patterns, resolving review threads
- [local-repro.md](./local-repro.md) — mode/env matching and isolation guidance
- [ci-reading.md](./ci-reading.md) — reading CI without the script: failing steps, cancelled shards, canary noise, run attempts, docs-only runs, job pagination, job logs, flake detection
