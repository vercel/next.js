/**
 * Environment variables of the experimental Switchyard
 * (src/server/lib/switchyard.ts). The CI workflows and taskfile.js, which
 * can't import this, spell them out.
 */

/** `1` makes `next start` run behind switchyard. */
export const SWITCHYARD_ENV = '__NEXT_EXPERIMENTAL_SWITCHYARD'

/** Path to a switchyard executable; checked before the bundled one. */
export const SWITCHYARD_BINARY_ENV = '__NEXT_EXPERIMENTAL_SWITCHYARD_BINARY'

/** `1` makes `next`'s build compile switchyard into dist/server/switchyard. */
export const BUILD_SWITCHYARD_ENV = 'NEXT_BUILD_SWITCHYARD'

/** Passed only to the child process, never on its command line. */
export const SWITCHYARD_TOKEN_ENV = '__NEXT_PRIVATE_SWITCHYARD_TOKEN'

/**
 * `1` in a process whose Node server runs behind Switchyard: startSwitchyard
 * sets it before it starts that server. The Go workers this process starts
 * read it to get Switchyard's thread limit (routeGoMaxProcs in
 * native-route.external.ts).
 */
export const SWITCHYARD_SERVING_ENV = '__NEXT_PRIVATE_SWITCHYARD_SERVING'

/**
 * The most threads each Go worker (the route.go worker, and the proxy.go
 * worker if there is one) runs Go code on at once (the worker's GOMAXPROCS)
 * when `next start` runs behind Switchyard. It limits the workers, which run
 * the app's own handlers, not Switchyard's process. See routeGoMaxProcs in
 * native-route.external.ts for the default.
 */
export const SWITCHYARD_ROUTE_GO_MAXPROCS_ENV =
  '__NEXT_EXPERIMENTAL_SWITCHYARD_ROUTE_GO_MAXPROCS'
