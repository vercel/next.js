/**
 * Route-affine work queue for the adaptive static generation scheduler.
 *
 * Pages of the same route share per-process state while they render: loaded
 * modules, `"use cache"` and fetch cache entries, React caches. Spreading one
 * route over every worker repeats that work per worker and has several
 * workers render the same (possibly heavy) route at once. So:
 *
 * 1. Work-conserving: `take` returns pages whenever any page is left.
 * 2. A free worker claims a route nobody else is rendering and keeps taking
 *    chunks of it, in order, until it has handed out every page.
 * 3. Only when every remaining route is owned does a free worker help: it
 *    picks the owned route with the most remaining work and takes chunks
 *    from the end of its remaining pages, so the owner keeps going in order
 *    from the front.
 * 4. Every route tracks the average render time of its pages.
 *
 * This class is pure and has no timers, so it can be unit tested directly.
 */

export type RouteTask = { id: number; route: string }

type RouteCost = {
  pages: number
  avgMs: number
}

type Route<T extends RouteTask> = {
  name: string
  /** Position in the original route order. */
  order: number
  /** Not yet handed out, sorted by id. */
  pending: T[]
  owner: number | undefined
  cost: RouteCost
}

export type TakeResult<T> = {
  tasks: T[]
  placement: string
}

function median(values: number[]): number | undefined {
  if (values.length === 0) return undefined
  const sorted = [...values].sort((a, b) => a - b)
  const mid = sorted.length >> 1
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

function insertSorted<T extends RouteTask>(list: T[], task: T) {
  let lo = 0
  let hi = list.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (list[mid].id < task.id) lo = mid + 1
    else hi = mid
  }
  list.splice(lo, 0, task)
}

export class RouteQueue<T extends RouteTask> {
  private readonly routes = new Map<string, Route<T>>()
  private readonly ordered: Route<T>[] = []
  private nextClaim = 0
  private readonly owned = new Map<number, Route<T>>()
  private pendingCount = 0
  /** Median render time over measured routes, recomputed after a page completes. */
  private unmeasuredRouteMs: number | undefined

  constructor(tasks: readonly T[]) {
    for (const task of [...tasks].sort((a, b) => a.id - b.id)) {
      this.routeFor(task.route).pending.push(task)
      this.pendingCount++
    }
  }

  private routeFor(name: string): Route<T> {
    let route = this.routes.get(name)
    if (!route) {
      route = {
        name,
        order: this.routes.size,
        pending: [],
        owner: undefined,
        cost: { pages: 0, avgMs: 0 },
      }
      this.routes.set(name, route)
      this.ordered.push(route)
    }
    return route
  }

  /** Pages not handed out yet. */
  get size(): number {
    return this.pendingCount
  }

  costOf(route: string): RouteCost | undefined {
    return this.routes.get(route)?.cost
  }

  ownerOf(route: string): number | undefined {
    return this.routes.get(route)?.owner
  }

  private remainingWork(route: Route<T>): number {
    if (route.cost.pages > 0) return route.pending.length * route.cost.avgMs
    this.unmeasuredRouteMs ??=
      median(
        [...this.routes.values()]
          .filter((r) => r.cost.pages > 0)
          .map((r) => r.cost.avgMs)
      ) ?? 1
    return route.pending.length * this.unmeasuredRouteMs
  }

  /**
   * Hands `slot` up to `count` pages, following the rules at the top of this
   * file. Returns no pages only when none are left.
   */
  take(slot: number, count: number): TakeResult<T> {
    count = Math.max(1, count)
    if (this.pendingCount === 0) return { tasks: [], placement: 'none' }

    // 2a. Keep going on our own route.
    const own = this.owned.get(slot)
    if (own) {
      if (own.pending.length > 0) {
        return this.fromFront(own, count, 'route')
      }
      own.owner = undefined
      this.owned.delete(slot)
    }

    // 2b. Claim a route nobody is rendering.
    while (this.nextClaim < this.ordered.length) {
      const pick = this.ordered[this.nextClaim++]
      if (pick.owner !== undefined || pick.pending.length === 0) continue
      pick.owner = slot
      this.owned.set(slot, pick)
      return this.fromFront(pick, count, 'claim')
    }

    // 3. Everything left is owned by someone else: help the route with the
    // most remaining work, from the end.
    let best: Route<T> | undefined
    let mostWork = 0
    for (const route of this.owned.values()) {
      if (route.pending.length === 0) continue
      const work = this.remainingWork(route)
      if (
        !best ||
        work > mostWork ||
        (work === mostWork && route.order < best.order)
      ) {
        best = route
        mostWork = work
      }
    }
    return this.fromEnd(best!, count, 'help')
  }

  private fromFront(route: Route<T>, count: number, placement: string) {
    const tasks = route.pending.splice(0, count)
    this.pendingCount -= tasks.length
    return { tasks, placement: `${placement}:${route.name}` }
  }

  private fromEnd(route: Route<T>, count: number, placement: string) {
    const tasks = route.pending.splice(
      Math.max(0, route.pending.length - count)
    )
    this.pendingCount -= tasks.length
    return { tasks, placement: `${placement}:${route.name}` }
  }

  /** Puts handed-out pages back (refused, or the worker restarted). */
  giveBack(tasks: readonly T[]) {
    for (const task of tasks) {
      const route = this.routeFor(task.route)
      insertSorted(route.pending, task)
      // A refusal can reopen an earlier route. Skip still-owned routes on replay.
      if (route.owner === undefined) {
        this.nextClaim = Math.min(this.nextClaim, route.order)
      }
      this.pendingCount++
    }
  }

  /** A page finished; update its route's average render time. */
  complete(task: T, ms: number | undefined) {
    if (ms === undefined || !Number.isFinite(ms)) return
    this.unmeasuredRouteMs = undefined
    const cost = this.routeFor(task.route).cost
    cost.pages++
    cost.avgMs += (ms - cost.avgMs) / cost.pages
  }
}
