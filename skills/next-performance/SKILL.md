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
  request and `get` to inspect it. Pass `--url` if lockfile discovery cannot
  find a custom dev server. The server retains up to 500 completed requests.
  If it reports that Request Insights is disabled, say so and ask before
  setting `experimental.requestInsights: true` in `next.config`. Once the user
  agrees, restart the same development command, wait until it is ready, and
  reproduce the affected request once. State that an unrecorded original
  request cannot be recovered.

- **Slow page shell or navigation:** Route tracing shows which awaits and
  Suspense boundaries a page can reach. Check for `--no-graph` in the
  project’s `next check --help` and `experimental.nextCheckRouteGraph: true`
  in its Next.js config. [Check requirements and enable route tracing][route-tracing]
  if the project needs setup. The preview requires private registry access.
  Run the local `next check /affected-page --json` with a concrete path.
  Follow the locations in `routes[].source`, then time the shell and delayed
  content in the same request. If the trace is unavailable, continue with
  source inspection and Request Insights.

- **App-wide audit:** For a requested review across routes, run the installed
  `next-route-graph audit`. Verify findings on the affected pages before
  attributing a slowdown to them. [Installation requirements][route-tracing].

- **Browser:** For slow startup or navigation, or excess client JavaScript, use
  `next-bundle-optimizer` in audit mode. If unavailable, ask before installing it:

  ```bash
  npx skills add vercel/next.js --skill next-bundle-optimizer
  ```

- **Unknown:** Compare server response timing with browser network and
  main-thread timing. Follow the dominant side or report the gap.

Report the measured bottleneck, evidence, and next action.

[route-tracing]: https://github.com/vercel/next.js/blob/77dba659f14395e97f058022d900de9fa242bf08/docs/01-app/03-api-reference/05-config/01-next-config-js/nextCheckRouteGraph.mdx#set-up-route-tracing
