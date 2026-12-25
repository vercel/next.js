import { RouteQueue, type RouteTask } from './route-queue'

/** `spec` like { a: 3, b: 2 } → a0 a1 a2 b0 b1, ids in that order. */
function tasksFor(spec: Record<string, number>): RouteTask[] {
  const tasks: RouteTask[] = []
  for (const [route, count] of Object.entries(spec)) {
    for (let i = 0; i < count; i++) tasks.push({ id: tasks.length, route })
  }
  return tasks
}

const ids = (tasks: RouteTask[]) => tasks.map((t) => t.id)

/** Finish pages of `route` taking `ms` each, to teach the queue its cost. */
function completeAll(
  queue: RouteQueue<RouteTask>,
  tasks: RouteTask[],
  ms: number
) {
  for (const task of tasks) queue.complete(task, ms)
}

describe('RouteQueue', () => {
  it('lets a free worker claim an unowned route and keep pulling it in order', () => {
    const queue = new RouteQueue(tasksFor({ a: 5, b: 3 }))
    const first = queue.take(0, 2)
    expect(ids(first.tasks)).toEqual([0, 1])
    expect(first.placement).toBe('claim:a')
    expect(queue.ownerOf('a')).toBe(0)

    // Another worker can't claim `a`; it claims `b`.
    const other = queue.take(1, 2)
    expect(ids(other.tasks)).toEqual([5, 6])
    expect(queue.ownerOf('b')).toBe(1)

    // Worker 0 keeps going on `a` from the front.
    const next = queue.take(0, 2)
    expect(ids(next.tasks)).toEqual([2, 3])
    expect(next.placement).toBe('route:a')
  })

  it('claims the next free route once its own route is handed out', () => {
    const queue = new RouteQueue(tasksFor({ a: 2, b: 2, c: 2 }))
    expect(queue.take(0, 2).placement).toBe('claim:a')
    expect(queue.take(1, 1).placement).toBe('claim:b')
    // `a` is fully handed out; worker 0 moves to the free route `c`, not `b`.
    const next = queue.take(0, 2)
    expect(next.placement).toBe('claim:c')
    expect(ids(next.tasks)).toEqual([4, 5])
    expect(queue.ownerOf('a')).toBeUndefined()
  })

  it('helps the owned route with the most remaining work, from the end', () => {
    const queue = new RouteQueue(tasksFor({ a: 10, b: 4 }))
    queue.take(0, 1) // worker 0 owns a: 9 left
    queue.take(1, 1) // worker 1 owns b: 3 left
    // Worker 2 finds nothing free and helps `a` from its end.
    const help = queue.take(2, 3)
    expect(help.placement).toBe('help:a')
    expect(ids(help.tasks)).toEqual([7, 8, 9])
    // The owner continues in order from the front.
    expect(ids(queue.take(0, 2).tasks)).toEqual([1, 2])
    // Ownership doesn't move to the helper.
    expect(queue.ownerOf('a')).toBe(0)
  })

  it('reclaims a returned route in the original order', () => {
    const queue = new RouteQueue(tasksFor({ a: 1, b: 1, c: 1, d: 1 }))
    const a = queue.take(0, 1)
    expect(queue.take(0, 1).placement).toBe('claim:b')
    queue.giveBack(a.tasks)
    expect(queue.take(1, 1).placement).toBe('claim:a')
    expect(queue.take(0, 1).placement).toBe('claim:c')
    expect(queue.take(0, 1).placement).toBe('claim:d')
  })

  it('weights remaining work by measured cost when choosing whom to help', () => {
    const queue = new RouteQueue(tasksFor({ a: 10, b: 4, c: 1, d: 1 }))
    const a = queue.take(0, 1).tasks
    const b = queue.take(1, 1).tasks
    // `b` pages are 10x as expensive as `a` pages.
    completeAll(queue, a, 100)
    completeAll(queue, b, 1000)
    completeAll(queue, queue.take(2, 1).tasks, 100) // c
    completeAll(queue, queue.take(2, 1).tasks, 100) // d
    // a: 9 * 100ms left, b: 3 * 1000ms left.
    expect(queue.take(2, 1).placement).toBe('help:b')
  })

  it('is work-conserving: hands out pages while any are left', () => {
    const queue = new RouteQueue(tasksFor({ a: 7, b: 1, c: 3 }))
    const seen = new Set<number>()
    let worker = 0
    while (queue.size > 0) {
      const { tasks } = queue.take(worker, 2)
      expect(tasks.length).toBeGreaterThan(0)
      for (const task of tasks) {
        expect(seen.has(task.id)).toBe(false)
        seen.add(task.id)
      }
      worker = (worker + 1) % 3
    }
    expect(seen.size).toBe(11)
    expect(queue.take(0, 2).tasks).toEqual([])
  })

  it('puts returned pages back in order and lets the owner take them again', () => {
    const queue = new RouteQueue(tasksFor({ a: 5 }))
    const taken = queue.take(0, 3).tasks
    queue.giveBack([taken[2], taken[0]])
    expect(queue.size).toBe(4)
    expect(ids(queue.take(0, 3).tasks)).toEqual([0, 2, 3])
  })

  it('tracks average render time per route', () => {
    const queue = new RouteQueue(tasksFor({ a: 3 }))
    const tasks = queue.take(0, 3).tasks
    queue.complete(tasks[0], 100)
    queue.complete(tasks[1], 300)
    queue.complete(tasks[2], undefined)
    expect(queue.costOf('a')).toEqual({
      pages: 2,
      avgMs: 200,
    })
  })
})
