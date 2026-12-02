import { serializeAndCoalesce } from 'next/dist/server/lib/router-utils/serialize-and-coalesce'

function createControlledTask() {
  let active = 0
  let maxActive = 0
  let snapshot = 0
  let published: number | undefined
  const observedSnapshots: number[] = []
  const releases: Array<(error?: Error) => void> = []

  const task = jest.fn(async () => {
    active++
    maxActive = Math.max(maxActive, active)
    // Read the "filesystem" when the run starts, like a watcher scan does.
    const observed = snapshot
    observedSnapshots.push(observed)
    try {
      await new Promise<void>((resolve, reject) => {
        releases.push((error) => (error ? reject(error) : resolve()))
      })
      // Publish what this run observed, like a watcher scan publishing routes.
      published = observed
    } finally {
      active--
    }
  })

  return {
    task,
    setSnapshot: (value: number) => {
      snapshot = value
    },
    release: (index: number, error?: Error) => releases[index](error),
    get maxActive() {
      return maxActive
    },
    get published() {
      return published
    },
    observedSnapshots,
  }
}

// Lets the runner react to a settled run.
const flush = () => new Promise<void>((resolve) => setImmediate(resolve))

describe('serializeAndCoalesce', () => {
  it('starts a run immediately when idle, including after a run succeeded', async () => {
    const controlled = createControlledTask()
    const trigger = serializeAndCoalesce(controlled.task)

    const first = trigger()
    expect(controlled.task).toHaveBeenCalledTimes(1)

    controlled.release(0)
    await first
    await flush()

    const second = trigger()
    expect(controlled.task).toHaveBeenCalledTimes(2)
    expect(second).not.toBe(first)

    controlled.release(1)
    await second
  })

  it('coalesces triggers during a paused run into one trailing run that publishes the latest state', async () => {
    const controlled = createControlledTask()
    const trigger = serializeAndCoalesce(controlled.task)

    controlled.setSnapshot(1)
    const first = trigger()

    controlled.setSnapshot(2)
    const second = trigger()
    controlled.setSnapshot(3)
    const third = trigger()
    // The filesystem changes again after the trailing run was requested.
    controlled.setSnapshot(4)

    await flush()
    expect(controlled.task).toHaveBeenCalledTimes(1)
    expect(second).toBe(third)

    controlled.release(0)
    await first
    await flush()

    expect(controlled.task).toHaveBeenCalledTimes(2)
    expect(controlled.observedSnapshots).toEqual([1, 4])

    controlled.release(1)
    await third
    await flush()

    expect(controlled.task).toHaveBeenCalledTimes(2)
    expect(controlled.published).toBe(4)
    expect(controlled.maxActive).toBe(1)
  })

  it('schedules another run for a trigger that arrives during the trailing run', async () => {
    const controlled = createControlledTask()
    const trigger = serializeAndCoalesce(controlled.task)

    trigger()
    const trailing = trigger()
    controlled.release(0)
    await flush()
    expect(controlled.task).toHaveBeenCalledTimes(2)

    controlled.setSnapshot(5)
    const afterTrailing = trigger()
    expect(afterTrailing).not.toBe(trailing)
    await flush()
    expect(controlled.task).toHaveBeenCalledTimes(2)

    controlled.release(1)
    await trailing
    await flush()
    expect(controlled.task).toHaveBeenCalledTimes(3)
    expect(controlled.observedSnapshots[2]).toBe(5)

    controlled.release(2)
    await afterTrailing
    expect(controlled.published).toBe(5)
    expect(controlled.maxActive).toBe(1)
  })

  it('keeps running pending and later triggers after a run rejects, without swallowing the error', async () => {
    const controlled = createControlledTask()
    const trigger = serializeAndCoalesce(controlled.task)
    const error = new Error('scan failed')

    const first = trigger()
    const pending = trigger()

    controlled.release(0, error)
    await expect(first).rejects.toBe(error)
    await flush()
    expect(controlled.task).toHaveBeenCalledTimes(2)

    controlled.release(1, error)
    await expect(pending).rejects.toBe(error)
    await flush()

    const later = trigger()
    expect(controlled.task).toHaveBeenCalledTimes(3)
    controlled.release(2)
    await expect(later).resolves.toBeUndefined()
    expect(controlled.maxActive).toBe(1)
  })

  it('treats a synchronous throw as a rejected run', async () => {
    const error = new Error('sync failure')
    let calls = 0
    const trigger = serializeAndCoalesce(() => {
      calls++
      if (calls === 1) throw error
      return Promise.resolve()
    })

    await expect(trigger()).rejects.toBe(error)
    await flush()
    await expect(trigger()).resolves.toBeUndefined()
    expect(calls).toBe(2)
  })
})
