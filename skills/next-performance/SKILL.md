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
When `next-dev-loop` hands over Request Insights `get` output, diagnose from that
output and application source. Report an evidence gap if it lacks the needed
detail; do not replay the request.

## Route the bottleneck

- **Server request:** For slow or intermittent App Router requests, keep the
  current development server running. If `next-dev-loop` supplied `get`
  output, use it without another query. Otherwise reproduce the affected
  request, then use its local `next experimental-request-insights list --json`
  to find the page or API request and
  `next experimental-request-insights get <request-id> --json` to inspect it.
  `list` returns structured summaries with flags such as
  `hasOpenTelemetryActivity`. `get` returns the complete request, including any
  OpenTelemetry span categories, attributes, and events.
  If you know the URL of the running dev server, pass `--url <url>` to both
  commands to skip lockfile discovery. Otherwise, omit `--url` and let the CLI
  discover the server. The server retains up to 500 completed requests.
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
