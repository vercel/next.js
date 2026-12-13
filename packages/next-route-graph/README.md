# @next/route-graph

Next.js integration for [Turbograph](https://github.com/vercel-labs/turbograph) 0.10.0. Install this package and the matching Turbograph development dependency in the application. Turbograph and its platform binaries require private registry access during this preview.

- For one page, enable [`experimental.nextCheckRouteGraph`](../../docs/01-app/03-api-reference/05-config/01-next-config-js/nextCheckRouteGraph.mdx) and run `next check /dashboard`. The CLI adds source locations for data reads and Suspense boundaries to its runtime diagnostics.
- For an app-wide audit, run `next-route-graph audit` in the project directory. It runs the engine's built-in rules with the project's Turbograph configuration. Pass `--json` for machine-readable findings. The audit forwards the engine's exit status.

Both operations use the same project-installed native executable. Neither operation adds the engine to the application bundle.
