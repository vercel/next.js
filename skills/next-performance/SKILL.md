---
name: next-performance
description: >
  Slow Next.js app: load as the first step, before measuring anything yourself.
  Use when a route or request is slow or intermittent (including monorepo apps
  the user names without saying Next.js), browser startup or navigation is
  slow, client JavaScript is heavy, or the slow side is unknown. Also supports
  an on-demand performance audit across App Router pages.
---

# Next.js performance

Default: diagnose. Edit only on explicit request.

## Audit performance across routes

When asked for an app-wide performance review, use the installed Turbograph
engine to look for shared causes across page routes. Run the queries from the app directory.

1. List route patterns with `turbograph query routes` if the project exposes
   the Turbograph CLI. If only `next graph` is available, use the app's
   generated route types or its `app/` or `src/app/` page files to find the
   patterns. A dynamic page such as `/products/[id]` needs one source trace.
2. Run `next graph '/products/[id]' --json` for each page in scope, substituting
   its pattern. With the standalone Turbograph CLI, the equivalent is
   `turbograph query traps '/products/[id]' --json`. Look for a shared layout
   that waits before rendering its children, independent UI held up by the
   same data read, or a fallback that shows nothing while data loads.
3. Group candidates by source file and line. List the affected pages once per
   cause, and identify any pages the graph could only partially trace. Confirm
   the effect on a representative concrete URL with request timings or a
   browser navigation before calling it a bottleneck. If graph tooling is
   unavailable, use the measurements below and report the scope you covered.

## Route the bottleneck

- **Server request:** For slow or intermittent App Router requests, keep the
  current development server running. Reproduce the affected request, then use
  its local `next experimental-request-insights list` to find the page or API
  request and `get` to inspect it. Pass `--url` if lockfile discovery cannot
  find a custom dev server. The server retains up to 500 completed requests.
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
