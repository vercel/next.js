---
name: next-performance
description: >
  Slow Next.js app: load as the first step, before measuring anything yourself.
  Use when a route or request is slow or intermittent (including monorepo apps
  the user names without saying Next.js), browser startup or navigation is
  slow, client JavaScript is heavy, or the slow side is unknown.
---

# Next.js performance

Default: diagnose. Edit only on explicit request.

## Route the bottleneck

- **Server request:** For slow or intermittent App Router requests, keep the
  current development server running. Reproduce the affected request, then use
  its local `next experimental-request-insights list` to find the page or API
  request and `get` to inspect it. For optional skill attribution, set
  `NEXT_TELEMETRY_SKILL` to `next-performance` for each `list` or `get` command
  using your command runner's per-command environment or your shell's
  equivalent. The inline `NEXT_TELEMETRY_SKILL=next-performance` prefix is
  POSIX shell syntax; don't use it in PowerShell or `cmd.exe`. If you can't set
  the variable for only that command, run the command without it. Pass `--url`
  if lockfile discovery cannot find a custom dev server. The server retains up
  to 500 completed requests.
  If it reports that Request Insights is disabled, say so and ask before
  setting `experimental.requestInsights: true` in `next.config`. Once the user
  agrees, restart the same development command, wait until it is ready, and
  reproduce the affected request once. State that an unrecorded original
  request cannot be recovered.

- **Browser:** For slow startup or navigation, or excess client JavaScript, use
  `next-bundle-optimizer` in audit mode. If unavailable, ask before installing it:

  ```bash
  npx skills add vercel/next.js --skill next-bundle-optimizer
  ```

- **Unknown:** Compare server response timing with browser network and
  main-thread timing. Follow the dominant side or report the gap.

Report the measured bottleneck, evidence, and next action.
