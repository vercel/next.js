import v8 from 'v8'
import { runInNewContext } from 'vm'
import { getBindingsSync } from 'next/dist/build/swc'
import type {
  Binding,
  MemorySample as NativeMemorySample,
} from 'next/dist/build/swc/types'
import {
  type MemorySample,
  MemoryPressureTracker,
  getGc,
  readMemorySample,
  startMemoryPressureMonitor,
  waitWhileUnderMemoryPressure,
  unavailableGc,
} from 'next/dist/lib/memory/pressure'

// `getGc` takes `gc` from a new context; stub it to control what it finds.
jest.mock('vm', () => ({ runInNewContext: jest.fn() }))
// Memory is sampled natively (`TurboMalloc::memory_sample`, tested in Rust);
// stub the bindings to control the samples.
jest.mock('next/dist/build/swc', () => ({ getBindingsSync: jest.fn() }))

const GiB = 1024 ** 3

/** Stub the native memory sample, or `null` where it's unsupported. */
function stubNativeSample(sample: NativeMemorySample | null) {
  // Only `getMemorySample` is used.
  jest.mocked(getBindingsSync).mockReturnValue({
    getMemorySample: () => sample,
  } as Partial<Binding> as Binding)
}

describe('memory pressure', () => {
  afterEach(() => {
    jest.restoreAllMocks()
    jest.mocked(getBindingsSync).mockReset()
    delete process.env.__NEXT_PRIVATE_MEMORY_PRESSURE_MODERATE
    delete process.env.__NEXT_PRIVATE_MEMORY_PRESSURE_CRITICAL
  })

  describe('readMemorySample', () => {
    it('reports the native sample with the tightest available fraction', () => {
      stubNativeSample({
        headroom: [
          { available: 10 * GiB, limit: 16 * GiB },
          { available: 0.4 * GiB, limit: 4 * GiB },
        ],
        stallSome: 12,
        stallFull: 3,
      })
      const sample = readMemorySample()
      expect(sample).toEqual({
        availableFraction: expect.closeTo(0.1),
        headroom: [
          { available: 10 * GiB, limit: 16 * GiB },
          { available: 0.4 * GiB, limit: 4 * GiB },
        ],
        stallSome: 12,
        stallFull: 3,
      })
    })

    it('leaves stalls undefined without pressure stall information', () => {
      stubNativeSample({ headroom: [{ available: 4 * GiB, limit: 16 * GiB }] })
      expect(readMemorySample()).toEqual({
        availableFraction: 0.25,
        headroom: [{ available: 4 * GiB, limit: 16 * GiB }],
        stallSome: undefined,
        stallFull: undefined,
      })
    })

    it('returns undefined where memory sampling is unsupported', () => {
      // e.g. the wasm bindings, or an unsupported platform.
      stubNativeSample(null)
      expect(readMemorySample()).toBeUndefined()
    })

    it('returns undefined when the bindings are not loaded', () => {
      jest.mocked(getBindingsSync).mockImplementation(() => {
        throw new Error('bindings not loaded yet')
      })
      expect(readMemorySample()).toBeUndefined()
    })
  })

  describe('MemoryPressureTracker', () => {
    /** A sample with one memory constraint of `limitGiB` and no stalls. */
    const sample = (
      availableGiB: number,
      limitGiB: number,
      stalls: { stallSome?: number; stallFull?: number } = {}
    ): MemorySample => ({
      availableFraction: availableGiB / limitGiB,
      headroom: [{ available: availableGiB * GiB, limit: limitGiB * GiB }],
      ...stalls,
    })

    it('applies fractional thresholds with hysteresis below the caps', () => {
      const tracker = new MemoryPressureTracker()
      const at = (fraction: number) => tracker.update(sample(fraction * 4, 4))
      expect(at(0.5)).toBe('none')
      expect(at(0.14)).toBe('moderate')
      // Leaving a level needs 5 points of headroom above its threshold.
      expect(at(0.17)).toBe('moderate')
      expect(at(0.21)).toBe('none')
      expect(at(0.04)).toBe('critical')
      expect(at(0.08)).toBe('critical')
      expect(at(0.12)).toBe('moderate')
    })

    it('caps the thresholds on large machines', () => {
      const tracker = new MemoryPressureTracker()
      // 20 GiB free is below 15% of 256 GiB, but well above the 2 GiB cap.
      expect(tracker.update(sample(20, 256))).toBe('none')
      expect(tracker.update(sample(1.5, 256))).toBe('moderate')
      expect(tracker.update(sample(0.5, 256))).toBe('critical')
    })

    it('scales the hysteresis margin with a capped threshold', () => {
      const tracker = new MemoryPressureTracker()
      expect(tracker.update(sample(1.9, 256))).toBe('moderate')
      // Leaving moderate needs 2 GiB × (20% / 15%) ≈ 2.67 GiB.
      expect(tracker.update(sample(2.5, 256))).toBe('moderate')
      expect(tracker.update(sample(2.8, 256))).toBe('none')
      expect(tracker.update(sample(0.9, 256))).toBe('critical')
      // Leaving critical needs 1 GiB × (10% / 5%) = 2 GiB.
      expect(tracker.update(sample(1.8, 256))).toBe('critical')
      expect(tracker.update(sample(2.1, 256))).toBe('moderate')
    })

    it('takes the worst of several constraints', () => {
      const tracker = new MemoryPressureTracker()
      expect(
        tracker.update({
          availableFraction: 0.1,
          headroom: [
            // The host has plenty left...
            { available: 100 * GiB, limit: 256 * GiB },
            // ...but the build's cgroup is nearly full.
            { available: 0.15 * GiB, limit: 4 * GiB },
          ],
        })
      ).toBe('critical')
    })

    it('escalates on memory stalls', () => {
      const tracker = new MemoryPressureTracker()
      expect(tracker.update(sample(16, 16, { stallSome: 10 }))).toBe('moderate')
      expect(
        tracker.update(sample(16, 16, { stallSome: 10, stallFull: 10 }))
      ).toBe('critical')
      // Stalls must drop to half the threshold to leave a level.
      expect(
        tracker.update(sample(16, 16, { stallSome: 6, stallFull: 4 }))
      ).toBe('moderate')
      expect(tracker.update(sample(16, 16, { stallSome: 4 }))).toBe('none')
    })

    it('drops to none without a sample', () => {
      const tracker = new MemoryPressureTracker()
      expect(tracker.update(sample(0.1, 4))).toBe('critical')
      stubNativeSample(null)
      expect(tracker.update()).toBe('none')
    })

    it('reads threshold overrides from the environment', () => {
      process.env.__NEXT_PRIVATE_MEMORY_PRESSURE_MODERATE = '1'
      process.env.__NEXT_PRIVATE_MEMORY_PRESSURE_CRITICAL = '1'
      expect(new MemoryPressureTracker().update(sample(0.9, 1))).toBe(
        'critical'
      )
    })

    it('does not cap an overridden threshold', () => {
      process.env.__NEXT_PRIVATE_MEMORY_PRESSURE_MODERATE = '0.5'
      const tracker = new MemoryPressureTracker()
      expect(tracker.update(sample(100, 256))).toBe('moderate')
      // The critical threshold isn't overridden, so it's still capped.
      expect(tracker.update(sample(5, 256))).toBe('moderate')
      expect(tracker.update(sample(0.5, 256))).toBe('critical')
    })

    it('does not cap an overridden critical threshold', () => {
      process.env.__NEXT_PRIVATE_MEMORY_PRESSURE_CRITICAL = '1'
      // The critical fraction is clamped to the moderate one (15%), uncapped.
      expect(new MemoryPressureTracker().update(sample(20, 256))).toBe(
        'critical'
      )
    })

    it('leaves a level with a tiny overridden threshold', () => {
      process.env.__NEXT_PRIVATE_MEMORY_PRESSURE_MODERATE = '1e-320'
      process.env.__NEXT_PRIVATE_MEMORY_PRESSURE_CRITICAL = '1e-320'
      const tracker = new MemoryPressureTracker()
      expect(tracker.update(sample(4, 4, { stallFull: 10 }))).toBe('critical')
      expect(tracker.update(sample(4, 4))).toBe('none')
    })
  })

  describe('getGc', () => {
    it('returns a no-op while gc is unavailable and retries later', () => {
      const run = jest.mocked(runInNewContext)
      const setFlags = jest.spyOn(v8, 'setFlagsFromString')
      // Another worker thread turned `--expose-gc` off in between.
      run.mockReturnValueOnce(undefined)
      expect(getGc()).toBe(unavailableGc)
      expect(setFlags).toHaveBeenLastCalledWith('--no-expose-gc')

      const gc = jest.fn()
      run.mockReturnValueOnce(gc)
      getGc()()
      expect(gc).toHaveBeenCalledTimes(1)
      // Once found, `gc` is reused without creating another context.
      expect(getGc()).toBe(gc)
      expect(run).toHaveBeenCalledTimes(2)
    })
  })

  describe('startMemoryPressureMonitor', () => {
    it('reports the initial level even when there is no pressure', () => {
      stubNativeSample({ headroom: [{ available: 12 * GiB, limit: 16 * GiB }] })
      const onChange = jest.fn()
      const stop = startMemoryPressureMonitor(onChange)
      stop()
      expect(onChange).toHaveBeenCalledWith({
        type: 'memory-pressure',
        level: 'none',
      })
    })

    it('only resets the level when memory cannot be sampled', () => {
      stubNativeSample(null)
      const setIntervalSpy = jest.spyOn(global, 'setInterval')
      const onChange = jest.fn()
      const stop = startMemoryPressureMonitor(onChange)
      stop()
      // Workers reused from an earlier phase must not keep a stale level.
      expect(onChange.mock.calls).toEqual([
        [{ type: 'memory-pressure', level: 'none' }],
      ])
      expect(setIntervalSpy).not.toHaveBeenCalled()
    })

    it('stops repeating critical notifications once samples disappear', () => {
      jest.useFakeTimers()
      try {
        stubNativeSample({
          headroom: [{ available: 0.1 * GiB, limit: 4 * GiB }],
        })
        const onChange = jest.fn()
        const stop = startMemoryPressureMonitor(onChange, {
          intervalMs: 100,
          criticalRepeatMs: 100,
        })
        expect(onChange).toHaveBeenLastCalledWith({
          type: 'memory-pressure',
          level: 'critical',
        })
        stubNativeSample(null)
        jest.advanceTimersByTime(500)
        stop()
        expect(onChange.mock.calls.map(([n]) => n.level)).toEqual([
          'critical',
          'none',
        ])
      } finally {
        jest.useRealTimers()
      }
    })
  })

  describe('waitWhileUnderMemoryPressure', () => {
    it('does not wait when memory cannot be sampled', async () => {
      stubNativeSample(null)
      const onWait = jest.fn()
      await waitWhileUnderMemoryPressure(new Promise(() => {}), onWait)
      expect(onWait).not.toHaveBeenCalled()
    })

    it('waits under pressure until pending work settles', async () => {
      stubNativeSample({
        headroom: [{ available: 0.1 * GiB, limit: 4 * GiB }],
      })
      let release!: () => void
      const pending = new Promise<void>((resolve) => {
        release = resolve
      })
      const onWait = jest.fn()
      let done = false
      const waiting = waitWhileUnderMemoryPressure(pending, onWait, {
        intervalMs: 10_000,
      }).then(() => {
        done = true
      })

      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(onWait).toHaveBeenCalledTimes(1)
      expect(done).toBe(false)

      release()
      await waiting
      expect(done).toBe(true)
    })
  })
})
