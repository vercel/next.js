import '../node-environment-baseline'
import { AsyncLocalStorage, createHook } from 'node:async_hooks'
import { execFile } from 'node:child_process'
import { createPromiseWithResolvers } from '../../shared/lib/promise-with-resolvers'
import {
  expectNoPendingImmediates as _expectNoPendingImmediates,
  ImmediateTracker,
  runWithNativeImmediateTracking,
  unpatchedSetImmediate,
  DANGEROUSLY_runPendingImmediatesAfterCurrentTask,
  DANGEROUSLY_startCapturingImmediatesInScheduler,
} from './fast-set-immediate.external'

import * as TimerScheduler from '../app-render/app-render-scheduling/timer-scheduler'
import * as ImmediateScheduler from '../app-render/app-render-scheduling/immediate-scheduler'
import * as MessagePortScheduler from '../app-render/app-render-scheduling/message-port-scheduler'
import * as NextTickScheduler from '../app-render/app-render-scheduling/next-tick-scheduler'

function createLogger() {
  const logs: string[] = []

  const { inspect } = require('node:util') as typeof import('node:util')
  const { writeFileSync } = require('node:fs') as typeof import('node:fs')

  const log = (...args: any[]) => {
    let logLine = args
      .map((arg) =>
        typeof arg === 'string' ? arg : inspect(arg, { colors: true })
      )
      .join(' ')

    logs.push(logLine)
    writeFileSync(process.stdout.fd, logLine + '\n')
  }

  writeFileSync(process.stdout.fd, '='.repeat(80) + '\n')
  return { logs, log }
}

/**
 * Whether `AsyncLocalStorage` is backed by `AsyncContextFrame`, which makes the
 * async context visible in `uncaughtException` handlers. It is enabled by
 * default in Node.js 24+ and opt-in via `--experimental-async-context-frame`
 * in earlier versions. Node.js 24 also accepts `--async-context-frame`. Flags
 * in `NODE_OPTIONS` are applied before CLI flags, and the last matching flag
 * wins.
 */
function isAsyncContextFrameEnabled(): boolean {
  let enabled = Number(process.versions.node.split('.')[0]) >= 24
  const flags = [
    ...(process.env.NODE_OPTIONS ?? '').split(/\s+/),
    ...process.execArgv,
  ]
  for (const flag of flags) {
    if (
      flag === '--async-context-frame' ||
      flag === '--experimental-async-context-frame'
    ) {
      enabled = true
    } else if (
      flag === '--no-async-context-frame' ||
      flag === '--no-experimental-async-context-frame'
    ) {
      enabled = false
    }
  }
  return enabled
}

describe.each([
  { description: 'Timer scheduler', scheduler: TimerScheduler },
  { description: 'Immediate scheduler', scheduler: ImmediateScheduler },
  { description: 'MessagePort scheduler', scheduler: MessagePortScheduler },
  { description: 'NextTick scheduler', scheduler: NextTickScheduler },
])('$description', ({ scheduler }) => {
  const { scheduleSequentialTasks } = scheduler

  function runPendingImmediatesAfterCurrentTask() {
    if (scheduler === NextTickScheduler) {
      DANGEROUSLY_startCapturingImmediatesInScheduler()
    } else {
      DANGEROUSLY_runPendingImmediatesAfterCurrentTask()
    }
  }

  function expectNoPendingImmediates() {
    if (scheduler === NextTickScheduler) {
      // The scheduler keeps running
    } else {
      _expectNoPendingImmediates()
    }
  }

  it('runs immediates after each task', async () => {
    const { log, logs } = createLogger()
    const done = createPromiseWithResolvers<void>()

    scheduleSequentialTasks([
      () => {
        runPendingImmediatesAfterCurrentTask()

        log('task 1')
        setImmediate(() => {
          log('task 1 -> immediate 1')
          process.nextTick(() => {
            log('task 1 -> immediate 1 -> nextTick 1')
            queueMicrotask(() => {
              log('task 1 -> immediate 1 -> nextTick 1 -> microtask 1')
            })
            queueMicrotask(() => {
              process.nextTick(() => {
                log(
                  'task 1 -> immediate 1 -> nextTick 1 -> microtask 2 -> nextTick'
                )
              })
            })
          })
        })
        setImmediate(() => {
          log('task 1 -> immediate 2')
        })
        process.nextTick(() => {
          log('task 1 -> nextTick 1')
          queueMicrotask(() => {
            log('task 1 -> nextTick 1 -> microtask 1')
          })
          queueMicrotask(() => {
            process.nextTick(() => {
              log('task 1 -> nextTick 1 -> microtask 2 -> nextTick')
            })
          })
          process.nextTick(() => {
            log('task 1 -> nextTick 1 -> nextTick 1')
          })
        })
      },
      () => {
        runPendingImmediatesAfterCurrentTask()

        log('task 2')
        setImmediate(() => {
          log('task 2 -> immediate 1')
          setImmediate(() => {
            log('task 2 -> immediate 1 -> immediate 1')
          })
        })
      },
      () => {
        log('task 3')
        try {
          expectNoPendingImmediates()
          done.resolve()
        } catch (err) {
          done.reject(err)
        }
      },
    ])

    await done.promise

    expect(logs).toEqual([
      // ===================================
      'task 1',
      'task 1 -> nextTick 1',
      'task 1 -> nextTick 1 -> nextTick 1',
      'task 1 -> nextTick 1 -> microtask 1',
      'task 1 -> nextTick 1 -> microtask 2 -> nextTick',
      // ======================
      'task 1 -> immediate 1',
      'task 1 -> immediate 1 -> nextTick 1',
      'task 1 -> immediate 1 -> nextTick 1 -> microtask 1',
      'task 1 -> immediate 1 -> nextTick 1 -> microtask 2 -> nextTick',
      // ======================
      'task 1 -> immediate 2',
      // ===================================
      'task 2',
      // ======================
      'task 2 -> immediate 1',
      // ======================
      'task 2 -> immediate 1 -> immediate 1',
      // ===================================
      'task 3',
    ])
  })

  it('only affects the task it is called in', async () => {
    // This test includes a native setImmediate, so we want to avoid
    // flakiness due to timer/immediate interleaving
    const { log, logs } = createLogger()
    const done = createPromiseWithResolvers<void>()

    scheduleSequentialTasks([
      () => {
        runPendingImmediatesAfterCurrentTask()

        log('task 1')
        setImmediate(() => {
          log('task 1 -> immediate 1 (fast)')
          setImmediate(() => {
            log('task 1 -> immediate 1 (fast) -> immediate 1 (fast)')
          })
        })
      },
      () => {
        log('task 2')
        try {
          expectNoPendingImmediates()
          // resolved elsewhere
        } catch (err) {
          done.reject(err)
        }

        // NOTE: native immediate
        setImmediate(() => {
          log('task 2 -> immediate 1 (native)')
          done.resolve()
        })
      },
      () => {
        log('task 3')
        try {
          expectNoPendingImmediates()
          // resolved elsewhere
        } catch (err) {
          done.reject(err)
        }
      },
    ])

    await done.promise

    expect(logs).toEqual([
      // ===================================
      'task 1',
      // ======================
      'task 1 -> immediate 1 (fast)',
      // ======================
      'task 1 -> immediate 1 (fast) -> immediate 1 (fast)',
      // ===================================
      'task 2',
      // ===================================
      'task 3',
      // ======================
      'task 2 -> immediate 1 (native)',
    ])
  })

  it('does not run immediates scheduled before it was called', async () => {
    // This test includes a native setImmediate, so we want to avoid
    // flakiness due to timer/immediate interleaving
    const { log, logs } = createLogger()
    const done = createPromiseWithResolvers<void>()

    scheduleSequentialTasks([
      () => {
        log('task 1')

        // NOTE: native immediate
        setImmediate(() => {
          log('task 1 -> immediate 1 (native)')
          done.resolve()
        })

        runPendingImmediatesAfterCurrentTask()

        setImmediate(() => {
          log('task 1 -> immediate 2 (fast)')
        })
      },
      () => {
        log('task 2')
        try {
          expectNoPendingImmediates()
          // resolved elsewhere
        } catch (err) {
          done.reject(err)
        }
      },
    ])

    await done.promise

    expect(logs).toEqual([
      // ===================================
      'task 1',
      // ======================
      'task 1 -> immediate 2 (fast)',
      // ===================================
      'task 2',
      // ======================
      'task 1 -> immediate 1 (native)',
    ])
  })

  it('runs immediates scheduled in nextTick', async () => {
    const { log, logs } = createLogger()
    const done = createPromiseWithResolvers<void>()

    scheduleSequentialTasks([
      () => {
        runPendingImmediatesAfterCurrentTask()

        log('task 1')
        process.nextTick(() => {
          setImmediate(() => {
            log('task 1 -> nextTick -> immediate 1')
            process.nextTick(() => {
              setImmediate(() => {
                log(
                  'task 1 -> nextTick -> immediate 1 -> nextTick -> immediate 1'
                )
              })
            })
          })
        })
      },
      () => {
        log('task 2')
        try {
          expectNoPendingImmediates()
          done.resolve()
        } catch (err) {
          done.reject(err)
        }
      },
    ])

    await done.promise

    expect(logs).toEqual([
      // ===================================
      'task 1',
      // ======================
      'task 1 -> nextTick -> immediate 1',
      // ======================
      'task 1 -> nextTick -> immediate 1 -> nextTick -> immediate 1',
      // ===================================
      'task 2',
    ])
  })

  it('runs ticks and microtasks from immediates before moving onto the next task', async () => {
    const { log, logs } = createLogger()
    const done = createPromiseWithResolvers<void>()

    scheduleSequentialTasks([
      () => {
        runPendingImmediatesAfterCurrentTask()

        log('task 1')
        setImmediate(() => {
          log('task 1 -> immediate 1')
          queueMicrotask(() => {
            log('task 1 -> immediate 1 -> microtask 1')
            queueMicrotask(() => {
              log('task 1 -> immediate 1 -> microtask 1 -> microtask 1')
            })
            process.nextTick(() => {
              log('task 1 -> immediate 1 -> microtask 1 -> nextTick')
            })
          })
          process.nextTick(() => {
            log('task 1 -> immediate 1 -> nextTick')
          })
        })
      },
      () => {
        log('task 2')
        try {
          expectNoPendingImmediates()
          done.resolve()
        } catch (err) {
          done.reject(err)
        }
      },
    ])

    await done.promise

    expect(logs).toEqual([
      // ===================================
      'task 1',
      // ======================
      'task 1 -> immediate 1',
      'task 1 -> immediate 1 -> nextTick',
      'task 1 -> immediate 1 -> microtask 1',
      'task 1 -> immediate 1 -> microtask 1 -> microtask 1',
      'task 1 -> immediate 1 -> microtask 1 -> nextTick',
      // ===================================
      'task 2',
    ])
  })

  it('runs microtasks queued by a nextTick callback before the next immediate', async () => {
    const { log, logs } = createLogger()
    const done = createPromiseWithResolvers<void>()

    scheduleSequentialTasks([
      () => {
        runPendingImmediatesAfterCurrentTask()

        log('task 1')
        setImmediate(() => {
          log('task 1 -> immediate 1')
          queueMicrotask(() => {
            process.nextTick(() => {
              log('task 1 -> immediate 1 -> microtask -> nextTick')
              queueMicrotask(() => {
                log(
                  'task 1 -> immediate 1 -> microtask -> nextTick -> microtask'
                )
              })
            })
          })
          setImmediate(() => {
            log('task 1 -> immediate 2')
          })
        })
      },
      () => {
        log('task 2')
        try {
          expectNoPendingImmediates()
          done.resolve()
        } catch (err) {
          done.reject(err)
        }
      },
    ])

    await done.promise

    expect(logs).toEqual([
      // ===================================
      'task 1',
      // ======================
      'task 1 -> immediate 1',
      'task 1 -> immediate 1 -> microtask -> nextTick',
      'task 1 -> immediate 1 -> microtask -> nextTick -> microtask',
      // ======================
      'task 1 -> immediate 2',
      // ===================================
      'task 2',
    ])
  })

  it('runs immediates scheduled in a microtask queued by a nextTick callback', async () => {
    const { log, logs } = createLogger()
    const done = createPromiseWithResolvers<void>()

    scheduleSequentialTasks([
      () => {
        runPendingImmediatesAfterCurrentTask()

        log('task 1')
        setImmediate(() => {
          log('task 1 -> immediate 1')
          queueMicrotask(() => {
            process.nextTick(() => {
              queueMicrotask(() => {
                setImmediate(() => {
                  log(
                    'task 1 -> immediate 1 -> microtask -> nextTick -> microtask -> immediate 1'
                  )
                })
              })
            })
          })
        })
      },
      () => {
        log('task 2')
        try {
          expectNoPendingImmediates()
          done.resolve()
        } catch (err) {
          done.reject(err)
        }
      },
    ])

    await done.promise

    expect(logs).toEqual([
      // ===================================
      'task 1',
      // ======================
      'task 1 -> immediate 1',
      // ======================
      'task 1 -> immediate 1 -> microtask -> nextTick -> microtask -> immediate 1',
      // ===================================
      'task 2',
    ])
  })

  describe('native immediate tracking', () => {
    it('separates explicit trackers, forwards arguments and results, and restores the parent scope', async () => {
      const first = new ImmediateTracker()
      const second = new ImmediateTracker()
      const render = (value: string, count: number) => {
        setImmediate(() => {})
        return { value, count }
      }

      runWithNativeImmediateTracking(first, () => {
        expect(
          runWithNativeImmediateTracking(second, render, 'second', 2)
        ).toEqual({
          value: 'second',
          count: 2,
        })
        expect(first.hasPendingImmediates()).toBe(false)
        expect(second.hasPendingImmediates()).toBe(true)
        expect(render('first', 1)).toEqual({ value: 'first', count: 1 })
        expect(first.hasPendingImmediates()).toBe(true)
      })

      await Promise.all([
        new Promise<void>((resolve) => first.onIdle(resolve)),
        new Promise<void>((resolve) => second.onIdle(resolve)),
      ])

      const error = new Error('render failed')
      runWithNativeImmediateTracking(first, () => {
        expect(() =>
          runWithNativeImmediateTracking(second, () => {
            throw error
          })
        ).toThrow(error)
        setImmediate(() => {})
        expect(first.hasPendingImmediates()).toBe(true)
        expect(second.hasPendingImmediates()).toBe(false)
      })

      await new Promise<void>((resolve) => first.onIdle(resolve))
      setImmediate(() => {})
      expect(first.hasPendingImmediates()).toBe(false)
      expect(second.hasPendingImmediates()).toBe(false)
      await new Promise<void>((resolve) => unpatchedSetImmediate(resolve))
    })

    it('coalesces a synchronous burst of native immediates into at most two checks', async () => {
      const tracker = new ImmediateTracker()
      const storage = new AsyncLocalStorage<symbol>()
      const marker = Symbol('immediate burst')
      const count = 32
      const callback = jest.fn()
      let nativeImmediates = 0
      const hook = createHook({
        init(_asyncId, type) {
          if (type === 'Immediate' && storage.getStore() === marker) {
            nativeImmediates++
          }
        },
      })

      hook.enable()
      try {
        await storage.run(marker, () =>
          runWithNativeImmediateTracking(tracker, async () => {
            for (let index = 0; index < count; index++) {
              setImmediate(callback)
            }
            expect(nativeImmediates).toBe(count + 1)
            expect(callback).not.toHaveBeenCalled()
            await new Promise<void>((resolve) => tracker.onIdle(resolve))
          })
        )
        expect(callback).toHaveBeenCalledTimes(count)
        expect(nativeImmediates).toBeLessThanOrEqual(count + 2)
        expect(tracker.hasPendingImmediates()).toBe(false)
      } finally {
        hook.disable()
      }
    })

    it('waits for callback, microtask, and nextTick work queued after a successor check', async () => {
      for (const source of ['callback', 'microtask', 'nextTick']) {
        const tracker = new ImmediateTracker()
        const events: string[] = []
        const done = createPromiseWithResolvers<void>()

        runWithNativeImmediateTracking(tracker, () => {
          setImmediate(() => events.push('first'))
          // The first sentinel queues its successor before this callback runs.
          setImmediate(() => {
            events.push('second')
            const scheduleDescendant = () => {
              setImmediate(() => {
                events.push(source)
                setImmediate(() => {
                  events.push('descendant')
                  done.resolve()
                })
              })
            }
            if (source === 'callback') {
              scheduleDescendant()
            } else if (source === 'microtask') {
              queueMicrotask(scheduleDescendant)
            } else {
              process.nextTick(scheduleDescendant)
            }
          })
        })

        await Promise.all([
          done.promise,
          new Promise<void>((resolve) => {
            tracker.onIdle(() => {
              events.push('idle')
              resolve()
            })
          }),
        ])
        expect(events).toEqual([
          'first',
          'second',
          source,
          'descendant',
          'idle',
        ])
        expect(tracker.hasPendingImmediates()).toBe(false)
      }
    })

    it('tracks native descendants before a readiness subscription', async () => {
      const events: string[] = []
      const tracker = new ImmediateTracker()
      runWithNativeImmediateTracking(tracker, () => {
        setImmediate(() => {
          events.push('root')
          setImmediate(() => events.push('callback'))
          process.nextTick(() => {
            setImmediate(() => events.push('nextTick'))
          })
          queueMicrotask(() => {
            setImmediate(() => {
              events.push('microtask')
              queueMicrotask(() => {
                process.nextTick(() => {
                  setImmediate(() => events.push('nested nextTick'))
                })
              })
            })
          })
        })
      })

      await new Promise<void>((resolve) => unpatchedSetImmediate(resolve))
      expect(events).toEqual(['root'])
      expect(tracker.hasPendingImmediates()).toBe(true)

      await new Promise<void>((resolve) => tracker.onIdle(resolve))
      expect(events).toEqual([
        'root',
        'callback',
        'nextTick',
        'microtask',
        'nested nextTick',
      ])
      expect(tracker.hasPendingImmediates()).toBe(false)
    })

    it('waits for a native sentinel on every subscription and tracks later batches', async () => {
      const tracker = new ImmediateTracker()
      await runWithNativeImmediateTracking(tracker, async () => {
        const events: string[] = []
        let previousReady: Promise<void> | undefined

        for (const batch of ['first', 'second']) {
          unpatchedSetImmediate(() => events.push(`${batch} control`))
          const ready = new Promise<void>((resolve) => tracker.onIdle(resolve))
          const otherReady = new Promise<void>((resolve) =>
            tracker.onIdle(resolve)
          )
          expect(ready).not.toBe(previousReady)
          expect(ready).not.toBe(otherReady)
          let settled = false
          ready.then(() => {
            settled = true
          })
          await Promise.resolve()
          expect(settled).toBe(false)

          await Promise.all([ready, otherReady])
          expect(events.at(-1)).toBe(`${batch} control`)
          setImmediate(() => {
            setImmediate(() => events.push(batch))
          })
          expect(tracker.hasPendingImmediates()).toBe(true)
          await new Promise<void>((resolve) => tracker.onIdle(resolve))
          expect(events.at(-1)).toBe(batch)
          expect(tracker.hasPendingImmediates()).toBe(false)
          previousReady = ready
        }
      })
    })

    it('cancels idle subscriptions independently and accepts later subscriptions', async () => {
      const tracker = new ImmediateTracker()
      await runWithNativeImmediateTracking(tracker, async () => {
        const cancelled = jest.fn()
        const active = jest.fn()
        const cancel = tracker.onIdle(cancelled)
        tracker.onIdle(active)
        cancel()
        cancel()

        await new Promise<void>((resolve) => tracker.onIdle(resolve))
        expect(cancelled).not.toHaveBeenCalled()
        expect(active).toHaveBeenCalledTimes(1)

        tracker.onIdle(cancelled)
        await new Promise<void>((resolve) => tracker.onIdle(resolve))
        expect(cancelled).toHaveBeenCalledTimes(1)
        expect(active).toHaveBeenCalledTimes(1)
      })
    })

    it('preserves subscriber context across cancellation, resubscription, and listener reentry', async () => {
      const tracker = new ImmediateTracker()
      const subscriberTracker = new ImmediateTracker()
      const storage = new AsyncLocalStorage<string>()
      const events: string[] = []
      const cancelled = jest.fn()
      const cancel = tracker.onIdle(cancelled)
      cancel()
      const notified = createPromiseWithResolvers<void>()
      const reentered = createPromiseWithResolvers<void>()

      storage.run('work', () =>
        runWithNativeImmediateTracking(tracker, () => {
          setImmediate(() => events.push(`work: ${storage.getStore()}`))
        })
      )
      storage.run('subscriber', () =>
        runWithNativeImmediateTracking(subscriberTracker, () => {
          tracker.onIdle(() => {
            events.push(`idle: ${storage.getStore()}`)
            setImmediate(() =>
              events.push(`listener work: ${storage.getStore()}`)
            )
            tracker.onIdle(() => {
              events.push(`reentered: ${storage.getStore()}`)
              reentered.resolve()
            })
            cancel()
            notified.resolve()
          })
        })
      )

      await notified.promise
      expect(subscriberTracker.hasPendingImmediates()).toBe(true)
      await reentered.promise
      expect(cancelled).not.toHaveBeenCalled()
      expect(events).toEqual([
        'work: work',
        'idle: subscriber',
        'listener work: subscriber',
        'reentered: subscriber',
      ])
      expect(tracker.hasPendingImmediates()).toBe(false)
      expect(subscriberTracker.hasPendingImmediates()).toBe(false)
      expect(storage.getStore()).toBeUndefined()
    })

    it('exits after cancelling an idle subscription with recurring unreferenced immediates', async () => {
      const { promisify } = require('node:util') as typeof import('node:util')
      const subprocess = promisify(execFile)(
        process.execPath,
        [
          '--require',
          require.resolve('tsx/cjs'),
          '--eval',
          `
          require(${JSON.stringify(require.resolve('../node-environment-baseline'))})
          const { ImmediateTracker, runWithNativeImmediateTracking } =
            require(${JSON.stringify(require.resolve('./fast-set-immediate.external'))})
          const assert = require('node:assert/strict')
          const tracker = new ImmediateTracker()
          let callbacks = 0
          process.on('exit', () => {
            assert.ok(callbacks >= 5, 'The subscription must keep the process alive until cancellation')
          })

          runWithNativeImmediateTracking(tracker, () => {
            const repeat = () => {
              callbacks++
              if (callbacks === 5) {
                cancel()
                cancel()
                console.log('cancelled')
              }
              setImmediate(repeat).unref()
            }
            setImmediate(repeat).unref()
            const cancel = tracker.onIdle(() => {
              throw new Error('Recurring immediates must not report idle')
            })
          })
        `,
        ],
        { timeout: 10_000, killSignal: 'SIGKILL' }
      )
      try {
        const { stdout, stderr } = await subprocess
        expect(stderr).toBe('')
        expect(stdout.trim()).toBe('cancelled')
      } finally {
        subprocess.child.kill('SIGKILL')
      }
    })

    it('keeps native scheduling unless fast scheduling is explicitly enabled', async () => {
      const events: string[] = []
      const done = createPromiseWithResolvers<void>()

      const tracker = new ImmediateTracker()
      runWithNativeImmediateTracking(tracker, () => {
        scheduleSequentialTasks([
          () => {
            events.push('first task')
            unpatchedSetImmediate(() => events.push('native control'))
            setImmediate(() => {
              events.push('native')
              setImmediate(() => events.push('native nested'))
            })

            runPendingImmediatesAfterCurrentTask()
            setImmediate(() => {
              events.push('fast')
              setImmediate(() => events.push('fast nested'))
            })
            new Promise<void>((resolve) => tracker.onIdle(resolve)).then(
              done.resolve,
              done.reject
            )
          },
          () => events.push('second task'),
        ])
      })

      await done.promise
      expectNoPendingImmediates()
      expect(events).toEqual([
        'first task',
        'fast',
        'fast nested',
        'second task',
        'native control',
        'native',
        'native nested',
      ])
    })

    it('isolates renders that resume from the same promise', async () => {
      const first = new ImmediateTracker()
      const second = new ImmediateTracker()
      const shared = createPromiseWithResolvers<void>()
      const outside = shared.promise.then(() => {
        setImmediate(() => {})
        expect(first.hasPendingImmediates()).toBe(false)
        expect(second.hasPendingImmediates()).toBe(false)
      })
      const observed: string[] = []
      const render = (nested: boolean) => {
        const resumed = shared.promise.then(() => {
          setImmediate(() => {
            observed.push(nested ? 'second' : 'first')
            if (nested) {
              setImmediate(() => {
                setImmediate(() => observed.push('second descendant'))
              })
            }
          })
        })
        if (!nested) {
          unpatchedSetImmediate(shared.resolve)
        }
        return resumed
      }

      const firstResumed = runWithNativeImmediateTracking(first, render, false)
      const secondResumed = runWithNativeImmediateTracking(second, render, true)
      await Promise.all([firstResumed, secondResumed, outside])
      expect(first.hasPendingImmediates()).toBe(true)
      expect(second.hasPendingImmediates()).toBe(true)

      await new Promise<void>((resolve) => first.onIdle(resolve))
      expect(first.hasPendingImmediates()).toBe(false)
      expect(second.hasPendingImmediates()).toBe(true)
      await new Promise<void>((resolve) => second.onIdle(resolve))
      expect(observed).toEqual(['first', 'second', 'second descendant'])
      expect(second.hasPendingImmediates()).toBe(false)
    })

    it('preserves native callback arguments, handles, cancellation, and disposal', async () => {
      const tracker = new ImmediateTracker()
      await runWithNativeImmediateTracking(tracker, async () => {
        const timers = require('node:timers') as typeof import('node:timers')
        let receiver: NodeJS.Immediate | undefined
        const callback = jest.fn(function (
          this: NodeJS.Immediate,
          ..._args: unknown[]
        ) {
          receiver = this
        })
        const value = { message: 'native arguments' }
        const immediate = timers.setImmediate(callback, value, 42)
        const control = unpatchedSetImmediate(() => {})
        expect(Object.getPrototypeOf(immediate)).toBe(
          Object.getPrototypeOf(control)
        )
        clearImmediate(control)
        expect(immediate.hasRef()).toBe(true)
        expect(immediate.unref()).toBe(immediate)
        expect(immediate.hasRef()).toBe(false)
        expect(immediate.ref()).toBe(immediate)
        expect(immediate.hasRef()).toBe(true)

        const cancelled = jest.fn()
        const cleared = setImmediate(cancelled)
        process.nextTick(() => {
          timers.clearImmediate(cleared)
          timers.clearImmediate(cleared)
        })
        const disposed = setImmediate(cancelled)
        const { runInThisContext } =
          require('node:vm') as typeof import('node:vm')
        // Jest's Symbol.dispose polyfill is not the symbol on native handles.
        const nativeDispose: typeof Symbol.dispose =
          runInThisContext('Symbol.dispose')
        disposed[nativeDispose]()
        disposed[nativeDispose]()
        // TODO(as-any): pre-existing cast, not yet reviewed
        // eslint-disable-next-line @next/internal/no-as-any
        expect(() => setImmediate(undefined as any)).toThrow(/callback/)

        await new Promise<void>((resolve) => tracker.onIdle(resolve))
        expect(callback).toHaveBeenCalledTimes(1)
        expect(callback).toHaveBeenCalledWith(value, 42)
        expect(receiver).toBe(immediate)
        expect(cancelled).not.toHaveBeenCalled()
        expect(tracker.hasPendingImmediates()).toBe(false)
      })
    })

    it('preserves native promisified values and AbortError semantics', async () => {
      const { promisify } = require('node:util') as typeof import('node:util')
      const timersPromises =
        require('node:timers/promises') as typeof import('node:timers/promises')

      const tracker = new ImmediateTracker()
      await runWithNativeImmediateTracking(tracker, async () => {
        for (const immediate of [
          promisify(setImmediate),
          timersPromises.setImmediate,
        ]) {
          const value = { message: 'native value' }
          const values: unknown[] = []
          const fulfilled = immediate(value, { ref: false }).then((result) => {
            setImmediate(() => values.push(result))
          })
          await new Promise<void>((resolve) => tracker.onIdle(resolve))
          await fulfilled
          expect(values).toEqual([value])

          const controller = new AbortController()
          const reason = new Error('cancel native immediate')
          const cancelled = immediate(undefined, { signal: controller.signal })
          controller.abort(reason)
          await expect(cancelled).rejects.toMatchObject({
            name: 'AbortError',
            code: 'ABORT_ERR',
            cause: reason,
          })
          await expect(
            immediate(undefined, { signal: controller.signal })
          ).rejects.toMatchObject({
            name: 'AbortError',
            code: 'ABORT_ERR',
            cause: reason,
          })
          await new Promise<void>((resolve) => tracker.onIdle(resolve))
          expect(tracker.hasPendingImmediates()).toBe(false)
        }
      })
    })
  })

  describe('alternate sources of immediates', () => {
    it('promisify(setImmediate)', async () => {
      // `setImmediate` defines a `util.promisify.custom`, and so does our patch.
      const { log, logs } = createLogger()
      const done = createPromiseWithResolvers<void>()

      const { promisify } = require('node:util') as typeof import('node:util')
      const promisifiedSetImmediate = promisify(setImmediate)

      scheduleSequentialTasks([
        () => {
          runPendingImmediatesAfterCurrentTask()

          log('task 1')
          promisifiedSetImmediate().then(() => {
            log('task 1 -> immediate 1')
          })
        },
        () => {
          log('task 2')
          try {
            expectNoPendingImmediates()
            done.resolve()
          } catch (err) {
            done.reject(err)
          }
        },
      ])

      await done.promise

      expect(logs).toEqual([
        // ===================================
        'task 1',
        // ======================
        'task 1 -> immediate 1',
        // ======================
        'task 2',
      ])
    })

    it('require("node:timers").setImmediate', async () => {
      const { log, logs } = createLogger()
      const done = createPromiseWithResolvers<void>()

      const timers = require('node:timers') as typeof import('node:timers')

      scheduleSequentialTasks([
        () => {
          runPendingImmediatesAfterCurrentTask()

          log('task 1')
          timers.setImmediate(() => {
            log('task 1 -> immediate 1')
          })
        },
        () => {
          log('task 2')
          try {
            expectNoPendingImmediates()
            done.resolve()
          } catch (err) {
            done.reject(err)
          }
        },
      ])

      await done.promise

      expect(logs).toEqual([
        // ===================================
        'task 1',
        // ======================
        'task 1 -> immediate 1',
        // ======================
        'task 2',
      ])
    })

    it('require("node:timers/promises").setImmediate', async () => {
      const { log, logs } = createLogger()
      const done = createPromiseWithResolvers<void>()

      const timersPromises =
        require('node:timers/promises') as typeof import('node:timers/promises')

      scheduleSequentialTasks([
        () => {
          runPendingImmediatesAfterCurrentTask()

          log('task 1')
          timersPromises.setImmediate().then(() => {
            log('task 1 -> immediate 1')
          })
        },
        () => {
          log('task 2')
          try {
            expectNoPendingImmediates()
            done.resolve()
          } catch (err) {
            done.reject(err)
          }
        },
      ])

      await done.promise

      expect(logs).toEqual([
        // ===================================
        'task 1',
        // ======================
        'task 1 -> immediate 1',
        // ======================
        'task 2',
      ])
    })
  })

  describe('patched function behavior', () => {
    describe('setImmediate', () => {
      it('extra arguments are passed to callback', async () => {
        const done = createPromiseWithResolvers<void>()
        const passedArgs = [1, 2, 3]

        scheduleSequentialTasks([
          () => {
            runPendingImmediatesAfterCurrentTask()

            setImmediate(
              (...receivedArgs) => {
                try {
                  expect(passedArgs).toEqual(receivedArgs)
                  done.resolve()
                } catch (err) {
                  done.reject(err)
                }
              },
              ...passedArgs
            )
          },
        ])

        await done.promise
      })

      it('validates the first argument', async () => {
        const done = createPromiseWithResolvers<void>()

        scheduleSequentialTasks([
          () => {
            runPendingImmediatesAfterCurrentTask()

            try {
              // TODO(as-any): pre-existing cast, not yet reviewed
              // eslint-disable-next-line @next/internal/no-as-any
              expect(() => setImmediate(undefined as any)).toThrow(
                /The "callback" argument must be of type function. Received undefined/
              )
              // TODO(as-any): pre-existing cast, not yet reviewed
              // eslint-disable-next-line @next/internal/no-as-any
              expect(() => setImmediate('not a callback' as any)).toThrow(
                /The "callback" argument must be of type function. Received type string/
              )
              done.resolve()
            } catch (err) {
              done.reject(err)
            }
          },
        ])

        await done.promise
      })
    })

    describe('process.nextTick', () => {
      it('extra arguments are passed to callback', async () => {
        const done = createPromiseWithResolvers<void>()
        const passedArgs = [1, 2, 3]

        scheduleSequentialTasks([
          () => {
            runPendingImmediatesAfterCurrentTask()

            process.nextTick(
              (...receivedArgs: unknown[]) => {
                try {
                  expect(passedArgs).toEqual(receivedArgs)
                  done.resolve()
                } catch (err) {
                  done.reject(err)
                }
              },
              ...passedArgs
            )
          },
        ])

        await done.promise
      })

      it('validates the first argument', async () => {
        const done = createPromiseWithResolvers<void>()

        scheduleSequentialTasks([
          () => {
            runPendingImmediatesAfterCurrentTask()

            try {
              // TODO(as-any): pre-existing cast, not yet reviewed
              // eslint-disable-next-line @next/internal/no-as-any
              expect(() => process.nextTick(undefined as any)).toThrow(
                /The "callback" argument must be of type function. Received undefined/
              )
              // TODO(as-any): pre-existing cast, not yet reviewed
              // eslint-disable-next-line @next/internal/no-as-any
              expect(() => process.nextTick('not a callback' as any)).toThrow(
                /The "callback" argument must be of type function. Received type string/
              )
              done.resolve()
            } catch (err) {
              done.reject(err)
            }
          },
        ])

        await done.promise
      })
    })
  })

  describe('async context propagation', () => {
    it('shares capture across promise continuations without leaking it to the next task', async () => {
      const { log, logs } = createLogger()
      const context = new AsyncLocalStorage<string>()
      const shared = createPromiseWithResolvers<void>()
      const done = createPromiseWithResolvers<void>()

      for (const name of ['A', 'B']) {
        context
          .run(name, async () => {
            await shared.promise
            log(`${name} resumed :: ${context.getStore()}`)
            if (name === 'A') {
              runPendingImmediatesAfterCurrentTask()
            }
            setImmediate(() => {
              log(`${name} immediate :: ${context.getStore()}`)
              if (name === 'A') {
                setImmediate(() =>
                  log(`A nested immediate :: ${context.getStore()}`)
                )
              }
            })
          })
          .catch(done.reject)
      }

      scheduleSequentialTasks([
        () => {
          try {
            expectNoPendingImmediates()
            log('first task')
            shared.resolve()
          } catch (error) {
            done.reject(error)
          }
        },
        () => {
          try {
            expectNoPendingImmediates()
            log(`next task :: ${context.getStore()}`)
            context.run('B', () => {
              setImmediate(() => {
                log(`B native immediate :: ${context.getStore()}`)
                done.resolve()
              })
            })
          } catch (error) {
            done.reject(error)
          }
        },
        () => {
          try {
            expectNoPendingImmediates()
            log('last task')
          } catch (error) {
            done.reject(error)
          }
        },
      ])

      await done.promise

      expect(logs).toEqual([
        'first task',
        'A resumed :: A',
        'B resumed :: B',
        'A immediate :: A',
        'B immediate :: B',
        'A nested immediate :: A',
        'next task :: undefined',
        'last task',
        'B native immediate :: B',
      ])
    })

    it('propagates AsyncLocalStorage to setImmediate', async () => {
      const { log, logs } = createLogger()
      const done = createPromiseWithResolvers<void>()
      const Ctx = new AsyncLocalStorage<string>()

      scheduleSequentialTasks([
        () => {
          runPendingImmediatesAfterCurrentTask()
          Ctx.run('outer', () => {
            log(`task 1 :: ${Ctx.getStore()}`)
            setImmediate(() => {
              // The outer context should be readable here
              log(`task 1 -> immediate 1 :: ${Ctx.getStore()}`)
              // Shadow the outer context
              Ctx.run('inner', () => {
                setImmediate(() => {
                  // The inner context should be readable here
                  log(
                    `task 1 -> immediate 1 -> immediate 1 :: ${Ctx.getStore()}`
                  )
                })
              })
            })
          })
          setImmediate(() => {
            // The context should not be readable here
            log(`task 1 -> immediate 2 :: ${Ctx.getStore()}`)
          })
        },
        () => {
          // The context should not be readable here
          log(`task 2 :: ${Ctx.getStore()}`)
          try {
            expectNoPendingImmediates()
            done.resolve()
          } catch (err) {
            done.reject(err)
          }
        },
      ])

      await done.promise

      expect(logs).toEqual([
        // ===================================
        'task 1 :: outer',
        // ======================
        'task 1 -> immediate 1 :: outer',
        'task 1 -> immediate 2 :: undefined',
        // ======================
        'task 1 -> immediate 1 -> immediate 1 :: inner',
        // ===================================
        'task 2 :: undefined',
      ])
    })

    it('does not break AsyncLocalStorage propagation in process.nextTick', async () => {
      // We don't alter the implementation of `process.nextTick` much,
      // but we do patch it, so as a sanity check it's worth verifying that
      // we're not breaking async context propagation.

      const { log, logs } = createLogger()
      const done = createPromiseWithResolvers<void>()
      const Ctx = new AsyncLocalStorage<string>()

      scheduleSequentialTasks([
        () => {
          runPendingImmediatesAfterCurrentTask()

          Ctx.run('hello', () => {
            log(`task 1 :: ${Ctx.getStore()}`)
            process.nextTick(() => {
              // the context should be readable here
              log(`task 1 -> nextTick 1 :: ${Ctx.getStore()}`)
            })
          })
          process.nextTick(() => {
            // the context should not be readable here
            log(`task 1 -> nextTick 2 :: ${Ctx.getStore()}`)
          })
        },
        () => {
          // The context should not be readable here
          log(`task 2 :: ${Ctx.getStore()}`)
          try {
            expectNoPendingImmediates()
            done.resolve()
          } catch (err) {
            done.reject(err)
          }
        },
      ])

      await done.promise

      expect(logs).toEqual([
        // ===================================
        'task 1 :: hello',
        // ======================
        'task 1 -> nextTick 1 :: hello',
        'task 1 -> nextTick 2 :: undefined',
        // ===================================
        'task 2 :: undefined',
      ])
    })
  })

  describe('allows cancelling immediates', () => {
    it('synchronously', async () => {
      const { log, logs } = createLogger()

      const done = createPromiseWithResolvers<void>()

      scheduleSequentialTasks([
        () => {
          runPendingImmediatesAfterCurrentTask()

          log('task 1')
          setImmediate(() => {
            log('task 1 -> immediate 1')
          })
          const immediate2 = setImmediate(() => {
            log('task 1 -> immediate 2')
          })
          clearImmediate(immediate2)
        },
        () => {
          log('task 2')
          try {
            expectNoPendingImmediates()
            done.resolve()
          } catch (err) {
            done.reject(err)
          }
        },
      ])

      await done.promise

      expect(logs).toEqual([
        // ===================================
        'task 1',
        // ======================
        'task 1 -> immediate 1',
        // ===================================
        'task 2',
      ])
    })

    it('from a nextTick', async () => {
      const { log, logs } = createLogger()

      const done = createPromiseWithResolvers<void>()

      scheduleSequentialTasks([
        () => {
          runPendingImmediatesAfterCurrentTask()

          log('task 1')
          setImmediate(() => {
            log('task 1 -> immediate 1')
          })
          const immediate2 = setImmediate(() => {
            log('task 1 -> immediate 2')
          })
          process.nextTick(() => {
            clearImmediate(immediate2)
          })
        },
        () => {
          log('task 2')
          try {
            expectNoPendingImmediates()
            done.resolve()
          } catch (err) {
            done.reject(err)
          }
        },
      ])

      await done.promise

      expect(logs).toEqual([
        // ===================================
        'task 1',
        // ======================
        'task 1 -> immediate 1',
        // ===================================
        'task 2',
      ])
    })

    it('from another immediate', async () => {
      const { log, logs } = createLogger()

      const done = createPromiseWithResolvers<void>()

      scheduleSequentialTasks([
        () => {
          runPendingImmediatesAfterCurrentTask()

          log('task 1')
          setImmediate(() => {
            log('task 1 -> immediate 1')
            clearImmediate(immediate2)
          })
          const immediate2 = setImmediate(() => {
            log('task 1 -> immediate 2')
          })
        },
        () => {
          log('task 2')
          try {
            expectNoPendingImmediates()
            done.resolve()
          } catch (err) {
            done.reject(err)
          }
        },
      ])

      await done.promise

      expect(logs).toEqual([
        // ===================================
        'task 1',
        // ======================
        'task 1 -> immediate 1',
        // ===================================
        'task 2',
      ])
    })

    it('promisified - with an AbortSignal after creating', async () => {
      const { log, logs } = createLogger()

      const done = createPromiseWithResolvers<void>()

      const { promisify } = require('node:util') as typeof import('node:util')
      const promisifiedSetImmediate = promisify(setImmediate)

      const abortError = new Error('Stop right there')
      let thrownOnAbort: unknown

      scheduleSequentialTasks([
        () => {
          runPendingImmediatesAfterCurrentTask()

          log('task 1')
          setImmediate(() => {
            log('task 1 -> immediate 1')
          })

          const abortController = new AbortController()

          promisifiedSetImmediate(undefined, {
            signal: abortController.signal,
          }).then(
            () => {
              log('task 1 -> immediate 2')
            },
            (err) => {
              thrownOnAbort = err
            }
          )

          abortController.abort(abortError)
        },
        () => {
          log('task 2')
          try {
            expectNoPendingImmediates()
            done.resolve()
          } catch (err) {
            done.reject(err)
          }
        },
      ])

      await done.promise

      expect(logs).toEqual([
        // ===================================
        'task 1',
        // ======================
        'task 1 -> immediate 1',
        // ===================================
        'task 2',
      ])
      expect(thrownOnAbort).toBe(abortError)
    })

    it('promisified - with an AbortSignal that was already aborted', async () => {
      const { log, logs } = createLogger()

      const done = createPromiseWithResolvers<void>()

      const { promisify } = require('node:util') as typeof import('node:util')
      const promisifiedSetImmediate = promisify(setImmediate)

      const abortError = new Error('Stop right there')
      let thrownOnAbort: unknown

      scheduleSequentialTasks([
        () => {
          runPendingImmediatesAfterCurrentTask()

          log('task 1')
          setImmediate(() => {
            log('task 1 -> immediate 1')
          })

          const abortController = new AbortController()
          abortController.abort(abortError)

          promisifiedSetImmediate(undefined, {
            signal: abortController.signal,
          }).then(
            () => {
              log('task 1 -> immediate 2')
            },
            (err) => {
              thrownOnAbort = err
            }
          )
        },
        () => {
          log('task 2')
          try {
            expectNoPendingImmediates()
            done.resolve()
          } catch (err) {
            done.reject(err)
          }
        },
      ])

      await done.promise

      expect(logs).toEqual([
        // ===================================
        'task 1',
        // ======================
        'task 1 -> immediate 1',
        // ===================================
        'task 2',
      ])
      expect(thrownOnAbort).toBe(abortError)
    })
  })

  describe('uncaught errors in setImmediate do not affect surrounding tasks or other immediates', () => {
    type TriggeredUncaught = {
      error: unknown
      kind: 'uncaughtException' | 'unhandledRejection'
    }

    const trackUncaughtErrors = (
      handler: (
        error: unknown,
        kind: 'uncaughtException' | 'unhandledRejection'
      ) => void
    ) => {
      // We have to use this instead of `process.on("uncaughtException")`,
      // because if an actual "uncaughtException" event fires, Jest will fail the test.
      const onUncaughtException = (err: unknown) => {
        handler(err, 'uncaughtException')
      }
      process.setUncaughtExceptionCaptureCallback(onUncaughtException)

      // If an unhandled rejection occurs, Jest will fail the test.
      // Here, we're triggering one deliberately, so we need to work around Jest's behavior.
      // This seems to be the best we can do, and there's no official solution:
      // https://github.com/jestjs/jest/issues/5620
      const prevListeners = process.rawListeners('unhandledRejection')
      process.removeAllListeners('unhandledRejection')
      const onUnhandledRejection = (err: unknown) => {
        handler(err, 'unhandledRejection')
      }
      process.on('unhandledRejection', onUnhandledRejection)

      return {
        [Symbol.dispose]() {
          process.setUncaughtExceptionCaptureCallback(null)

          process.off('unhandledRejection', onUnhandledRejection)
          for (const listener of prevListeners) {
            process.on(
              'unhandledRejection',
              listener as NodeJS.UnhandledRejectionListener
            )
          }
        },
      }
    }

    it('preserves native nextTick error timing without capture', async () => {
      const { log, logs } = createLogger()
      const dones = {
        task1: createPromiseWithResolvers<void>(),
        task2: createPromiseWithResolvers<void>(),
        immediate: createPromiseWithResolvers<void>(),
      }
      const error = new Error('native nextTick error')
      const triggeredErrors: TriggeredUncaught[] = []

      using _u = trackUncaughtErrors((receivedError, kind) => {
        log(kind)
        triggeredErrors.push({ error: receivedError, kind })
      })

      const consoleWarnSpy = jest.spyOn(console, 'warn').mockImplementation()
      using _s = deferSync(() => consoleWarnSpy.mockRestore())

      scheduleSequentialTasks([
        () => {
          try {
            log('task 1')
            expectNoPendingImmediates()
            process.nextTick(() => {
              log('task 1 -> nextTick 1 (error)')
              throw error
            })
            process.nextTick(() => log('task 1 -> nextTick 2 (no error)'))
            setImmediate(() => {
              log('task 1 -> native immediate')
              dones.immediate.resolve()
            })
            dones.task1.resolve()
          } catch (caughtError) {
            dones.task1.reject(caughtError)
          }
        },
        () => {
          try {
            log('task 2')
            expectNoPendingImmediates()
            process.nextTick(() => log('task 2 -> nextTick 1'))
            dones.task2.resolve()
          } catch (caughtError) {
            dones.task2.reject(caughtError)
          }
        },
      ])

      await Promise.all(Object.values(dones).map((ctrl) => ctrl.promise))

      expectNoPendingImmediates()
      expect(triggeredErrors[0]?.error).toBe(error)
      expect(triggeredErrors).toEqual([{ error, kind: 'uncaughtException' }])
      if (scheduler === TimerScheduler || scheduler === ImmediateScheduler) {
        expect(logs).toEqual([
          'task 1',
          'task 1 -> nextTick 1 (error)',
          // if a nextTick errors, the rest of the tick queue will be executed
          // the next time that nextTicks can run...
          'uncaughtException',
          // ===================================
          'task 2',
          // ...so the second tick from task 1 runs in task 2.
          // (this is confusing, but that's the default behavior in Node)
          // NOTE: This is not a problem in practice, because we instrument all sequential tasks,
          // so `nextTick` is always patched.
          'task 1 -> nextTick 2 (no error)',
          'task 2 -> nextTick 1',
          // ===================================
          'task 1 -> native immediate',
        ])
        // Uncaught errors in nextTick do not interrupt the execution of timers,
        // and the native immediate still runs after the second sequential task,
        // so the scheduler doesn't warn.
        expect(consoleWarnSpy).not.toHaveBeenCalled()
      } else if (scheduler === MessagePortScheduler) {
        expect(logs).toEqual([
          'task 1',
          'task 1 -> nextTick 1 (error)',
          'uncaughtException',

          // An error in a nextTick spawned from a MessagePort task
          // interrupts the execution and reschedules the rest of the messages
          // to be processed later.
          // This means that the native immediate will run before 'task 2'.
          // (the leftover nextTicks from task 1 will be executed before it)
          'task 1 -> nextTick 2 (no error)',
          // ===================================
          'task 1 -> native immediate',

          // ===================================
          // The next time messages are processed happens after the native immediate,
          // so task 2 runs here instead.
          // NOTE: This is not a problem in practice, because we instrument all sequential tasks,
          // so `nextTick` is always patched.
          'task 2',
          'task 2 -> nextTick 1',
        ])
        // The scheduler notices that its sentinel immediate ran before the
        // second sequential tasks, and warns.
        expect(consoleWarnSpy).toHaveBeenCalledTimes(1)
        expect(consoleWarnSpy).toHaveBeenCalledWith(
          expect.stringContaining(
            'Next.js cannot guarantee that Cache Components will run as expected'
          )
        )
      } else {
        expect(logs).toEqual([
          'task 1',
          'task 1 -> nextTick 1 (error)',
          'task 1 -> nextTick 2 (no error)',
          // The NextTick scheduler relies on nextTick internally
          // and patches it, so errors from nextTick are rethrown in microtasks,
          // and do not interrupt task execution.
          'uncaughtException',
          'task 2',
          'task 2 -> nextTick 1',
          'task 1 -> native immediate',
        ])
        // Everything behaves as the scheduler expects.
        expect(consoleWarnSpy).not.toHaveBeenCalled()
      }
    })

    it('recovers from native callback and nextTick errors while tracking', async () => {
      const { promisify } = require('node:util') as typeof import('node:util')
      for (const kind of ['immediate', 'nextTick']) {
        const subprocess = promisify(execFile)(
          process.execPath,
          [
            '--require',
            require.resolve('tsx/cjs'),
            '--eval',
            `
            require(${JSON.stringify(require.resolve('../node-environment-baseline'))})
            const { ImmediateTracker, runWithNativeImmediateTracking } =
              require(${JSON.stringify(require.resolve('./fast-set-immediate.external'))})
            const events = []
            const expectedError = new Error('expected native error')
            process.on('uncaughtException', (error) => {
              if (error !== expectedError) {
                console.error(error)
                process.exit(1)
              }
              events.push('uncaughtException')
            })

            const tracker = new ImmediateTracker()
            runWithNativeImmediateTracking(tracker, async () => {
              setImmediate(() => {
                events.push('immediate')
                if (${JSON.stringify(kind)} === 'nextTick') {
                  process.nextTick(() => {
                    events.push('nextTick')
                    throw expectedError
                  })
                } else {
                  throw expectedError
                }
              })
              await new Promise((resolve) => tracker.onIdle(resolve))
              events.push('ready')
              setImmediate(() => events.push('later immediate'))
              await new Promise((resolve) => tracker.onIdle(resolve))
              console.log(JSON.stringify(events))
            }).catch((error) => {
              console.error(error)
              process.exit(1)
            })
          `,
          ],
          { timeout: 10_000, killSignal: 'SIGKILL' }
        )
        try {
          const { stdout, stderr } = await subprocess
          expect(stderr).toBe('')
          expect(JSON.parse(stdout)).toEqual([
            'immediate',
            ...(kind === 'nextTick' ? ['nextTick'] : []),
            'uncaughtException',
            'ready',
            'later immediate',
          ])
        } finally {
          subprocess.child.kill('SIGKILL')
        }
      }
    })

    it('sync errors trigger uncaughtException', async () => {
      const { log, logs } = createLogger()
      const done = createPromiseWithResolvers<void>()

      const Ctx = new AsyncLocalStorage<string>()
      const contextValue = 'hello'

      let triggeredError: TriggeredUncaught | undefined = undefined
      using _ = trackUncaughtErrors((error, kind) => {
        log(`${kind} - ${Ctx.getStore()}`)
        triggeredError = { error, kind }
      })

      const error = new Error('kaboom')

      Ctx.run(contextValue, () => {
        scheduleSequentialTasks([
          () => {
            runPendingImmediatesAfterCurrentTask()
            log('task 1')

            setImmediate(() => {
              log('task 1 -> immediate 1')

              // In the patch, we rethrow the synchronous error asynchronously,
              // so unfortunately ticks will run before uncaughtException.
              process.nextTick(() => {
                log('task 1 -> immediate 1 -> nextTick')
              })

              throw error
            })

            setImmediate(() => {
              log('task 1 -> immediate 2')
            })
          },
          () => {
            log('task 2')
            // This ensures that we don't fall into this task in an invalid state.
            try {
              expectNoPendingImmediates()
              done.resolve()
            } catch (err) {
              done.reject(err)
            }
          },
        ])
      })

      await done.promise

      expect(triggeredError).toEqual({ error, kind: 'uncaughtException' })

      expect(logs).toEqual([
        // ===================================
        'task 1',
        // ======================
        'task 1 -> immediate 1',
        'task 1 -> immediate 1 -> nextTick', // undesirable (too early) but acceptable

        // FIXME: without AsyncContextFrame, there's no async context in uncaughtException
        `uncaughtException - ${isAsyncContextFrameEnabled() ? contextValue : undefined}`,

        // ======================
        'task 1 -> immediate 2',
        // ===================================
        'task 2',
      ])
    })

    it('sync errors in nextTick trigger uncaughtException', async () => {
      const { log, logs } = createLogger()
      const done = createPromiseWithResolvers<void>()

      const Ctx = new AsyncLocalStorage<string>()
      const contextValue = 'hello'

      let triggeredError: TriggeredUncaught | undefined = undefined
      using _ = trackUncaughtErrors((error, kind) => {
        // Ideally, we can read the async context in an uncaughtException handler
        log(`${kind} - ${Ctx.getStore()}`)
        triggeredError = { error, kind }
      })

      const error = new Error('kaboom')

      Ctx.run(contextValue, () => {
        scheduleSequentialTasks([
          () => {
            runPendingImmediatesAfterCurrentTask()
            log('task 1')
            setImmediate(() => {
              log('task 1 -> immediate 1')
              process.nextTick(() => {
                log(`task 1 -> immediate 1 -> nextTick - ${Ctx.getStore()}`)
                throw error
              })
            })
            setImmediate(() => {
              log('task 1 -> immediate 2')
            })
          },
          () => {
            log('task 2')
            // This ensures that we don't fall into this task in an invalid state.
            try {
              expectNoPendingImmediates()
              done.resolve()
            } catch (err) {
              done.reject(err)
            }
          },
        ])
      })

      await done.promise

      expect(triggeredError).toEqual({ error, kind: 'uncaughtException' })

      expect(logs).toEqual([
        // ===================================
        'task 1',
        // ======================
        'task 1 -> immediate 1',
        `task 1 -> immediate 1 -> nextTick - ${contextValue}`,

        // FIXME: without AsyncContextFrame, there's no async context in uncaughtException
        `uncaughtException - ${isAsyncContextFrameEnabled() ? contextValue : undefined}`,

        // ======================
        'task 1 -> immediate 2',
        // ===================================
        'task 2',
      ])
    })

    it('sync errors in nextTick before immediate', async () => {
      const { log, logs } = createLogger()
      const done = createPromiseWithResolvers<void>()

      let triggeredError: TriggeredUncaught | undefined = undefined
      using _ = trackUncaughtErrors((error, kind) => {
        log(kind)
        triggeredError = { error, kind }
      })

      const error = new Error('kaboom')

      scheduleSequentialTasks([
        () => {
          runPendingImmediatesAfterCurrentTask()
          log('task 1')
          process.nextTick(() => {
            log('task 1 -> nextTick')
            throw error
          })
          setImmediate(() => {
            log('task 1 -> immediate 1')
          })
          setImmediate(() => {
            log('task 1 -> immediate 2')
          })
        },
        () => {
          log('task 2')
          // This ensures that we don't fall into this task in an invalid state.
          try {
            expectNoPendingImmediates()
            done.resolve()
          } catch (err) {
            done.reject(err)
          }
        },
      ])

      await done.promise

      expect(triggeredError).toEqual({ error, kind: 'uncaughtException' })

      expect(logs).toEqual([
        // ===================================
        'task 1',
        'task 1 -> nextTick',
        'uncaughtException',
        // ======================
        'task 1 -> immediate 1',
        // ======================
        'task 1 -> immediate 2',
        // ===================================
        'task 2',
      ])
    })

    describe('unhandled rejections', () => {
      type Case = {
        name: string
        immediate: (
          name: string,
          error: Error,
          log: (...args: any[]) => void
        ) => void
      }

      const unhandledRejectionCases: Case[] = [
        {
          name: 'Promise.resolve().then(...)',
          immediate: (name, error, log) => {
            log(name)
            void Promise.resolve().then(() => {
              log(`${name} :: erroring`)
              throw error
            })
          },
        },
        {
          name: 'throw in unawaited async IIFE',
          immediate: (name, error, log) => {
            log(name)
            void (async () => {
              await Promise.resolve()
              log(`${name} :: erroring`)
              throw error
            })()
          },
        },
        {
          name: 'Promise.reject(...)',
          immediate: (name, error, log) => {
            log(name)
            log(`${name} :: erroring`)
            Promise.reject(error)
          },
        },
        {
          name: 'throw in async immediate',
          immediate: async (name, error, log) => {
            log(name)
            await Promise.resolve()
            log(`${name} :: erroring`)
            throw error
          },
        },
      ]

      it.each(unhandledRejectionCases)('$name', async ({ immediate }) => {
        const { log, logs } = createLogger()
        const done = createPromiseWithResolvers<void>()

        const Ctx = new AsyncLocalStorage<string>()
        const contextValue = 'hello'

        let triggeredError: TriggeredUncaught | undefined = undefined
        using _ = trackUncaughtErrors((error, kind) => {
          // async context should be preserved
          log(`${kind} - ${Ctx.getStore()}`)
          triggeredError = { error, kind }
        })

        const error = new Error('kaboom')

        Ctx.run(contextValue, () => {
          scheduleSequentialTasks([
            () => {
              runPendingImmediatesAfterCurrentTask()
              log('task 1')
              setImmediate(() => {
                return immediate('task 1 -> immediate 1', error, log)
              })
              setImmediate(() => {
                log('task 1 -> immediate 2')
              })
            },
            () => {
              log('task 2')
              // This ensures that we don't fall into this task in an invalid state.
              try {
                expectNoPendingImmediates()
                setTimeout(done.resolve)
              } catch (err) {
                done.reject(err)
              }
            },
          ])
        })

        await done.promise

        expect(triggeredError).toEqual({ error, kind: 'unhandledRejection' })

        if (scheduler === NextTickScheduler) {
          expect(logs).toEqual([
            // ===================================
            'task 1',
            // ======================
            'task 1 -> immediate 1',
            'task 1 -> immediate 1 :: erroring',

            // FIXME: we would like to observe the rejection here...
            // `unhandledRejection - ${contextValue}`,

            // ======================
            'task 1 -> immediate 2',
            // ===================================
            'task 2',

            // FIXME: ...but it happens here, after the last task:
            `unhandledRejection - ${contextValue}`,
            // This is because unhandled rejections are only processed after the nextTick queue is empty:
            // https://github.com/nodejs/node/blob/d546e7fd0bc3cbb4bcc2baae6f3aa44d2e81a413/lib/internal/process/task_queues.js#L104-L105
            // and in the NextTick scheduler, both tasks are actually nextTicks.
          ])
        } else {
          expect(logs).toEqual([
            // ===================================
            'task 1',
            // ======================
            'task 1 -> immediate 1',
            'task 1 -> immediate 1 :: erroring',

            // FIXME: we would like to observe the rejection here...
            // `unhandledRejection - ${contextValue}`,

            // ======================
            'task 1 -> immediate 2',

            // FIXME: ...but it happens here, after the second immediate:
            `unhandledRejection - ${contextValue}`,
            // This is because unhandled rejections are only processed after the nextTick queue is empty:
            // https://github.com/nodejs/node/blob/d546e7fd0bc3cbb4bcc2baae6f3aa44d2e81a413/lib/internal/process/task_queues.js#L104-L105
            // and in our implementation, the second immediate is actually a nextTick.

            // ===================================
            'task 2',
          ])
        }
      })
    })
  })

  describe('error recovery', () => {
    // TODO(bail): fix these tests
    describe('when crashing, it bails out to native setImmediate and does not break subsequent calls', () => {
      const expectCorrectRunToWork = async () => {
        const { log, logs } = createLogger()
        const done = createPromiseWithResolvers<void>()

        scheduleSequentialTasks([
          () => {
            try {
              runPendingImmediatesAfterCurrentTask()
            } catch (err) {
              return done.reject(err)
            }

            log('task 1')

            setImmediate(() => {
              log('task 1 -> immediate 1')
            })
            setImmediate(() => {
              log('task 1 -> immediate 2')
            })
          },
          () => {
            log('task 2')

            try {
              expectNoPendingImmediates()
              done.resolve()
            } catch (err) {
              done.reject(err)
            }
          },
        ])

        await done.promise

        expect(logs).toEqual([
          'task 1',
          'task 1 -> immediate 1',
          'task 1 -> immediate 2',
          'task 2',
        ])
      }

      const schedulingCases = [
        {
          description: 'in sync code',
          scheduleCrash: (cb: () => void) => {
            cb()
          },
        },
        {
          description: 'in nextTick',
          scheduleCrash: (cb: () => void) => {
            process.nextTick(() => {
              cb()
            })
          },
        },
        {
          description: 'in microtask',
          scheduleCrash: (cb: () => void) => {
            queueMicrotask(() => {
              cb()
            })
          },
        },
        {
          description: 'after microtasks',
          scheduleCrash: (cb: () => void) => {
            queueMicrotask(() => {
              process.nextTick(() => {
                cb()
              })
            })
          },
        },
      ]

      describe('expectNoPendingImmediates in the same task as capture', () => {
        it.each(schedulingCases)(
          'after a crash - $description',
          async ({ scheduleCrash }) => {
            // This test includes a native setImmediate, so we want to avoid
            // flakiness due to timer/immediate interleaving
            // In the first run, we trigger a crash

            const { log, logs } = createLogger()
            const dones = [
              createPromiseWithResolvers<void>(),
              createPromiseWithResolvers<void>(),
              createPromiseWithResolvers<void>(),
            ]

            scheduleSequentialTasks([
              () => {
                log('task 1')
                // NOTE: native immediate
                setImmediate(() => {
                  log('task 1 -> native immediate')
                  dones[0].resolve()
                })
              },
              () => {
                log('task 2')
                runPendingImmediatesAfterCurrentTask()

                setImmediate(() => {
                  log('task 2 -> patched immediate 1')
                  dones[1].resolve()
                })

                setImmediate(() => {
                  log('task 2 -> patched immediate 2')
                  dones[2].resolve()
                })

                scheduleCrash(() => {
                  expect(() => _expectNoPendingImmediates()).toThrow()
                })
              },
            ])

            await Promise.all(dones.map((d) => d.promise))

            expect(logs).toEqual([
              'task 1',
              // The queued immediates should be rescheduled using native `setImmediate`,
              // so we should observe them happening after the native one we scheduled earlier
              'task 2',
              'task 1 -> native immediate',
              'task 2 -> patched immediate 1',
              'task 2 -> patched immediate 2',
            ])

            // The next run should work correctly
            await expectCorrectRunToWork()
          }
        )

        it.each(schedulingCases)(
          'after a crash in a patched immediate - $description',
          async ({ scheduleCrash }) => {
            // This test includes a native setImmediate, so we want to avoid
            // flakiness due to timer/immediate interleaving
            // In the first run, we trigger a crash

            const { log, logs } = createLogger()
            const dones = [
              createPromiseWithResolvers<void>(),
              createPromiseWithResolvers<void>(),
              createPromiseWithResolvers<void>(),
            ]

            scheduleSequentialTasks([
              () => {
                log('task 1')
                // NOTE: native immediate
                setImmediate(() => {
                  log('task 1 -> native immediate 1')
                  dones[0].resolve()
                })
              },
              () => {
                log('task 2')
                runPendingImmediatesAfterCurrentTask()

                setImmediate(() => {
                  log('task 2 -> patched immediate 1')
                  dones[1].resolve()
                })

                setImmediate(() => {
                  log('task 2 -> patched immediate 2')
                  scheduleCrash(() => {
                    expect(() => _expectNoPendingImmediates()).toThrow()
                  })
                })

                setImmediate(() => {
                  log('task 2 -> patched immediate 3')
                  dones[2].resolve()
                })
              },
            ])

            await Promise.all(dones.map((d) => d.promise))

            expect(logs).toEqual([
              'task 1',
              'task 2',
              'task 2 -> patched immediate 1',
              'task 2 -> patched immediate 2',
              // We trigger a crash inside 'patched immediate 2'.
              // The remaining queued immediate should be rescheduled using native `setImmediate`,
              // so we should observe it happening after the native one we scheduled earlier.
              'task 1 -> native immediate 1',
              'task 2 -> patched immediate 3',
            ])

            // The next run should work correctly
            await expectCorrectRunToWork()
          }
        )
      })
    })
  })
})

describe('module re-evaluation', () => {
  it('keeps unpatchedSetImmediate bound to the base original', () => {
    const baseUnpatchedSetImmediate = unpatchedSetImmediate

    for (let i = 0; i < 3; i++) {
      const previousPatchedSetImmediate = globalThis.setImmediate
      jest.resetModules()

      const reloaded =
        require('./fast-set-immediate.external') as typeof import('./fast-set-immediate.external')

      expect(reloaded.unpatchedSetImmediate).toBe(baseUnpatchedSetImmediate)
      expect(reloaded.unpatchedSetImmediate).not.toBe(
        previousPatchedSetImmediate
      )
    }
  })
})

function deferSync(callback: () => void): Disposable {
  return {
    [Symbol.dispose]: async () => {
      return callback()
    },
  }
}
