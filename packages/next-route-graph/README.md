# @next/route-graph

Inspect route source from the Next.js CLI. Next.js includes the matching graph engine. Run queries from the app directory.

| Command                                                | What it shows                                                                                                                                                                                     |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `next graph routes`                                    | The page and handler patterns discovered by Next.js, including the source file for each entry.                                                                                                    |
| `next graph traps '/products/[id]'`                    | Layouts and components reached from that page pattern, with explicit Suspense boundaries, segment loading fallbacks, awaits and unresolved calls. Indentation shows the source path to each site. |
| `next graph callers 'lib/products.ts#getProduct'`      | Locations that directly call the function or render the component, including imports under another name.                                                                                          |
| `next graph peers 'app/products/card.tsx#ProductCard'` | Other functions that call or render the same project definitions, ordered by the number of shared definitions.                                                                                    |

A targeted check such as `next check /products/42` includes the page file and up to four data reads with their enclosing Suspense boundaries. Pass `--no-graph` for runtime diagnostics alone. Whole-app checks skip source analysis.

Add `--json` to any query for rows with project-relative source locations. An empty result means the scan found no matching sites.

The route trace follows JavaScript and TypeScript source, including imports resolved through the project's TypeScript or JavaScript configuration. It follows layout children and named slots, and distinguishes evaluating an expression in a parent from rendering a component under a boundary. Both sides of conditionals can appear. External components, callbacks, dynamic dispatch and higher-order wrappers can leave gaps in a trace. The output cannot establish that a component suspends or that a navigation blocks. Verify those behaviors in a running app.

The queries run on demand. They do not build the app or add a runtime dependency to the client or server bundles.
