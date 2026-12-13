# @next/route-graph

This package connects Next.js to the project’s installed [Turbograph](https://github.com/vercel-labs/turbograph) 0.10.0 engine. It provides the Next.js API and CLI adapter. The native analyzer and built-in audit rules come from the restricted engine packages. [Check access, install the preview, and verify a trace](https://github.com/vercel/next.js/blob/77dba659f14395e97f058022d900de9fa242bf08/docs/01-app/03-api-reference/05-config/01-next-config-js/nextCheckRouteGraph.mdx#set-up-route-tracing).

- For one page, enable [`experimental.nextCheckRouteGraph`](../../docs/01-app/03-api-reference/05-config/01-next-config-js/nextCheckRouteGraph.mdx) and run `next check /dashboard`. The CLI adds source locations for data reads and Suspense boundaries to its runtime diagnostics.
- For an app-wide audit, run `next-route-graph audit` in the project directory. It runs the engine's built-in rules with the project's Turbograph configuration. Pass `--json` for machine-readable findings. The audit forwards the engine's exit status.

Both operations use the same project-installed native executable. Neither operation adds the engine to the application bundle.
