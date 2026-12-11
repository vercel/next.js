import fs from 'fs'
import os from 'os'
import v8 from 'v8'
import { runInNewContext } from 'vm'
import {
  type MemorySample,
  MemoryPressureTracker,
  getGc,
  readMemorySample,
  startMemoryPressureMonitor,
  unavailableGc,
} from 'next/dist/lib/memory/pressure'

// `getGc` takes `gc` from a new context; stub it to control what it finds.
jest.mock('vm', () => ({ runInNewContext: jest.fn() }))

const GiB = 1024 ** 3
const bytes = (gib: number) => String(Math.round(gib * GiB))

/** Stub the Linux `/proc` and `/sys/fs/cgroup` files the sampler reads. */
function stubFiles(files: Record<string, string>) {
  jest.spyOn(fs, 'readFileSync').mockImplementation(((file: string) => {
    if (file in files) return files[file]
    throw Object.assign(new Error(`ENOENT: ${file}`), { code: 'ENOENT' })
  }) as typeof fs.readFileSync)
}

const meminfo = (availableBytes: number) =>
  `MemTotal: ${(16 * GiB) / 1024} kB\nMemAvailable: ${availableBytes / 1024} kB\n`

const psi = (some: number, full: number) =>
  `some avg10=${some} avg60=0.00 avg300=0.00 total=0\nfull avg10=${full} avg60=0.00 avg300=0.00 total=0\n`

describe('memory pressure', () => {
  const originalPlatform = process.platform

  beforeEach(() => {
    Object.defineProperty(process, 'platform', { value: 'linux' })
    jest.spyOn(os, 'totalmem').mockReturnValue(16 * GiB)
  })

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: originalPlatform })
    jest.restoreAllMocks()
    delete process.env.__NEXT_PRIVATE_MEMORY_PRESSURE_MODERATE
    delete process.env.__NEXT_PRIVATE_MEMORY_PRESSURE_CRITICAL
  })

  describe('readMemorySample', () => {
    it('uses MemAvailable without a cgroup limit', () => {
      stubFiles({
        '/proc/self/cgroup': '0::/\n',
        '/proc/meminfo': meminfo(4 * GiB),
        '/proc/pressure/memory': psi(1.5, 0.5),
      })
      expect(readMemorySample()).toEqual({
        availableFraction: 0.25,
        headroom: [{ available: 4 * GiB, limit: 16 * GiB }],
        stallSome: 1.5,
        stallFull: 0.5,
      })
    })

    it('uses the cgroup v2 limit minus the working set', () => {
      stubFiles({
        '/proc/self/cgroup': '0::/build\n',
        '/proc/meminfo': meminfo(10 * GiB),
        '/sys/fs/cgroup/build/memory.max': `${4 * GiB}\n`,
        '/sys/fs/cgroup/build/memory.current': `${bytes(3.8)}\n`,
        '/sys/fs/cgroup/build/memory.stat': `active_file 1\ninactive_file ${bytes(0.2)}\n`,
        '/sys/fs/cgroup/build/memory.pressure': psi(12, 3),
        '/proc/pressure/memory': psi(0, 0),
      })
      const sample = readMemorySample()
      expect(sample.availableFraction).toBeCloseTo(0.1)
      // The cgroup's own PSI wins over the system-wide one.
      expect(sample.stallSome).toBe(12)
      expect(sample.stallFull).toBe(3)
      // Each constraint is reported against its own limit.
      expect(sample.headroom).toEqual([
        { available: 10 * GiB, limit: 16 * GiB },
        { available: expect.closeTo(0.4 * GiB, -3), limit: 4 * GiB },
      ])
    })

    it("uses a cgroup v2 ancestor's limit when it is the tightest", () => {
      stubFiles({
        '/proc/self/cgroup': '0::/parent/build\n',
        '/proc/meminfo': meminfo(10 * GiB),
        '/sys/fs/cgroup/parent/build/memory.max': 'max\n',
        '/sys/fs/cgroup/parent/build/memory.current': `${1 * GiB}\n`,
        '/sys/fs/cgroup/parent/build/memory.stat': 'inactive_file 0\n',
        '/sys/fs/cgroup/parent/memory.max': `${2 * GiB}\n`,
        '/sys/fs/cgroup/parent/memory.current': `${bytes(1.9)}\n`,
        '/sys/fs/cgroup/parent/memory.stat': 'inactive_file 0\n',
      })
      expect(readMemorySample().availableFraction).toBeCloseTo(0.05)
    })

    it('compares each cgroup with its own limit', () => {
      stubFiles({
        '/proc/self/cgroup': '0::/parent/build\n',
        '/proc/meminfo': meminfo(14 * GiB),
        // The build's own limit has 50% left...
        '/sys/fs/cgroup/parent/build/memory.max': `${bytes(1)}\n`,
        '/sys/fs/cgroup/parent/build/memory.current': `${bytes(0.5)}\n`,
        '/sys/fs/cgroup/parent/build/memory.stat': 'inactive_file 0\n',
        // ...but its parent, shared with siblings, has only 6% left.
        '/sys/fs/cgroup/parent/memory.max': `${bytes(10)}\n`,
        '/sys/fs/cgroup/parent/memory.current': `${bytes(9.4)}\n`,
        '/sys/fs/cgroup/parent/memory.stat': 'inactive_file 0\n',
      })
      expect(readMemorySample().availableFraction).toBeCloseTo(0.06)
    })

    it('reads usage of cgroup v1 ancestors', () => {
      stubFiles({
        '/proc/self/cgroup': '7:memory:/parent/build\n',
        '/proc/meminfo': meminfo(14 * GiB),
        '/sys/fs/cgroup/memory/parent/build/memory.limit_in_bytes':
          '9223372036854771712\n',
        '/sys/fs/cgroup/memory/parent/build/memory.usage_in_bytes': `${bytes(0.5)}\n`,
        '/sys/fs/cgroup/memory/parent/build/memory.stat': `hierarchical_memory_limit ${bytes(4)}\ntotal_inactive_file 0\n`,
        // Siblings use most of the parent's limit.
        '/sys/fs/cgroup/memory/parent/memory.limit_in_bytes': `${bytes(4)}\n`,
        '/sys/fs/cgroup/memory/parent/memory.usage_in_bytes': `${bytes(3.8)}\n`,
        '/sys/fs/cgroup/memory/parent/memory.stat': 'total_inactive_file 0\n',
      })
      expect(readMemorySample().availableFraction).toBeCloseTo(0.05)
    })

    it("uses the process's own cgroup v1 memory cgroup", () => {
      stubFiles({
        '/proc/self/cgroup':
          '12:cpu,cpuacct:/docker/abc\n11:memory:/docker/abc\n0::/docker/abc\n',
        '/proc/meminfo': meminfo(10 * GiB),
        // The controller root has no limit.
        '/sys/fs/cgroup/memory/memory.limit_in_bytes': '9223372036854771712\n',
        '/sys/fs/cgroup/memory/memory.usage_in_bytes': `${6 * GiB}\n`,
        '/sys/fs/cgroup/memory/memory.stat': 'total_inactive_file 0\n',
        '/sys/fs/cgroup/memory/docker/abc/memory.limit_in_bytes': `${4 * GiB}\n`,
        '/sys/fs/cgroup/memory/docker/abc/memory.usage_in_bytes': `${bytes(3.9)}\n`,
        '/sys/fs/cgroup/memory/docker/abc/memory.stat': `hierarchical_memory_limit 9223372036854771712\ntotal_inactive_file ${bytes(0.1)}\n`,
        // Unified hierarchy on a hybrid host: no memory controller here.
        '/sys/fs/cgroup/docker/abc/memory.pressure': psi(50, 50),
        '/proc/pressure/memory': psi(2, 1),
      })
      const sample = readMemorySample()
      expect(sample.availableFraction).toBeCloseTo(0.05)
      // There's no per-cgroup PSI with cgroup v1.
      expect(sample.stallSome).toBe(2)
    })

    it('applies a cgroup v1 hierarchical limit', () => {
      stubFiles({
        '/proc/self/cgroup': '5:memory:/job\n',
        '/proc/meminfo': meminfo(10 * GiB),
        '/sys/fs/cgroup/memory/job/memory.limit_in_bytes':
          '9223372036854771712\n',
        '/sys/fs/cgroup/memory/job/memory.usage_in_bytes': `${bytes(1.5)}\n`,
        '/sys/fs/cgroup/memory/job/memory.stat': `hierarchical_memory_limit ${2 * GiB}\ntotal_inactive_file 0\n`,
      })
      expect(readMemorySample().availableFraction).toBeCloseTo(0.25)
    })

    it('falls back to the cgroup v1 mount point inside a container without a cgroup namespace', () => {
      stubFiles({
        '/proc/self/cgroup': '11:memory:/docker/abc\n',
        '/proc/meminfo': meminfo(10 * GiB),
        '/sys/fs/cgroup/memory/memory.limit_in_bytes': `${2 * GiB}\n`,
        '/sys/fs/cgroup/memory/memory.usage_in_bytes': `${1 * GiB}\n`,
        '/sys/fs/cgroup/memory/memory.stat': 'total_inactive_file 0\n',
      })
      expect(readMemorySample().availableFraction).toBeCloseTo(0.5)
    })

    it('falls back to the cgroup v2 mount point inside a container without a cgroup namespace', () => {
      stubFiles({
        '/proc/self/cgroup': '0::/system.slice/docker-abc.scope\n',
        '/proc/meminfo': meminfo(10 * GiB),
        '/sys/fs/cgroup/memory.max': `${2 * GiB}\n`,
        '/sys/fs/cgroup/memory.current': `${bytes(1.5)}\n`,
        '/sys/fs/cgroup/memory.stat': 'inactive_file 0\n',
        '/sys/fs/cgroup/memory.pressure': psi(20, 0),
      })
      const sample = readMemorySample()
      expect(sample.availableFraction).toBeCloseTo(0.25)
      expect(sample.stallSome).toBe(20)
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
      stubFiles({
        '/proc/self/cgroup': '0::/\n',
        '/proc/meminfo': meminfo(12 * GiB),
      })
      const onChange = jest.fn()
      const stop = startMemoryPressureMonitor(onChange)
      stop()
      expect(onChange).toHaveBeenCalledWith({
        type: 'memory-pressure',
        level: 'none',
      })
    })
  })
})
