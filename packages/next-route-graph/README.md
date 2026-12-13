# @next/route-graph

This optional development dependency uses TypeScript to follow calls and JSX through an application’s source. Install the companion and Next.js from the same preview. [Installation and configuration](https://github.com/vercel/next.js/blob/codex/next-check-route-source/docs/01-app/03-api-reference/05-config/01-next-config-js/nextCheckRouteGraph.mdx#set-up-route-tracing)

- Run `next check /dashboard` with `experimental.nextCheckRouteGraph` enabled to see the page file and up to four await or Suspense locations alongside runtime diagnostics. A trace describes possible execution paths. Measure the running route to establish which path is slow.
- Run `next-route-graph query routes` to find page patterns or `next-route-graph query traps /dashboard --json` for a full source trace. Use `query callers 'lib/data.ts#read'` and `query peers 'lib/data.ts#read'` to explore a function’s callers and related functions.
- Run `next-route-graph audit --json` from the app directory for findings about relationships across files, including cached functions that reach request APIs, form actions and render boundaries. Findings include a rule ID, severity and source location. The command exits with 1 for audit errors, 0 for a completed audit with at most warnings, and 2 for a command or configuration error.

The analyzer runs in Node.js and stays outside the application bundle. Static analysis can leave calls unresolved, including callbacks and computed module paths.
