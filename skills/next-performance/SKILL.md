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
  its local `next experimental-request-insights list --json` to find the page
  or API request and `next experimental-request-insights get <request-id> --json`
  to inspect it. `list` returns structured summaries with flags such as
  `hasOpenTelemetryActivity`. `get` returns the complete request, including any
  OpenTelemetry span categories, attributes, and events.
  If you know the URL of the running dev server, pass `--url <url>` to both
  commands to skip lockfile discovery. Otherwise, omit `--url` and let the CLI
  discover the server. The server retains up to 500 completed requests.
  If it reports that Request Insights is disabled, the app set
  `experimental.requestInsights: false`; older Next.js versions instead report
  it is not enabled, because recording there is opt-in. Say which, and ask
  before removing the `false` or adding `experimental.requestInsights: true` to
  `next.config`. Once the user agrees, restart the same development command,
  wait until it is ready, and reproduce the affected request once. State that
  an unrecorded original request cannot be recovered.
  Read the result with **Reading a dev timeline** below.

- **Browser:** For slow startup or navigation, or excess client JavaScript, use
  `next-bundle-optimizer` in audit mode. If unavailable, ask before installing it:

  ```bash
  npx skills add vercel/next.js --skill next-bundle-optimizer
  ```

- **Unknown:** Compare server response timing with browser network and
  main-thread timing. Follow the dominant side or report the gap.

Report the measured bottleneck, evidence, and next action.

## Reading a dev timeline

The bundled Request Insights guide explains request kinds and gap attribution.
These dev-server effects distort a single request; weigh them before naming a
bottleneck:

- **Compilation is a `compile-path` span.** A cold route compile appears as
  `compile-path` inside the request that triggered it. It lasts until every
  compile running alongside it finishes, so when another route compiles at the
  same time, its time lands in the first request's `compile-path` and the
  other request has none.
- **With webpack, `compile route` spans under the proxy compile the proxy.**
  Their duration says nothing about compiling the page.
- **Static params generation has no span.** On a dynamic route, a gap at the
  start of `BaseServer.renderToResponseWithComponents` is usually static params
  generation, which loads and evaluates the route's modules in a worker. Confirm
  by repeating the request: time that disappears on the warm request was
  compilation or module evaluation.
- **Concurrent first requests share one compile.** Only the request that
  started the compile has the `compile-path` span; a request that starts while
  the same route is compiling waits in an untraced gap. Compare start times
  before blaming the later request.
- **Nested wrappers with the same duration are one interval.** Read the
  innermost span of the chain.
- **Repeated parallel spans overlap.** Measure the batch by its first start and
  last end.

Report compilation, static params generation, and Instant Insights as dev
overhead, separate from the request time a warm or production server would see.
