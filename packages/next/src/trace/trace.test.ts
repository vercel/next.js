import { mkdtemp, rm } from 'fs/promises'
import fs, { readFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import {
  PHASE_DEVELOPMENT_SERVER,
  PHASE_PRODUCTION_BUILD,
} from '../shared/lib/constants'
import { Span as RecordingSpan } from '../shared/lib/trace-span'
import { createJsonReporter } from './report/to-json'
import type { Reporter } from './report/types'
import type { TraceEvent } from './types'
import { setGlobal } from './shared'
import {
  clearTraceEvents,
  closeAllTraces,
  exportTraceState,
  flushAllTraces,
  getTraceEvents,
  initializeTraceState,
  recordSpan,
  recordTraceEvents,
  type Span,
  trace,
} from './trace'

function traceEvent(name: string): TraceEvent {
  return {
    name,
    duration: 1,
    timestamp: 1,
    id: 1,
    startTime: 1,
    tags: {},
  }
}

// Newline-delimited JSON: each line is an array of spans, as read by
// `test/lib/parse-trace-file.ts` and `trace-uploader.ts`.
function readSpans(file: string): TraceEvent[] {
  return readFileSync(file, 'utf-8')
    .split('\n')
    .filter(Boolean)
    .flatMap((line) => JSON.parse(line) as TraceEvent[])
}

function readSpanNames(file: string): string[] {
  return readSpans(file).map((event) => event.name)
}

describe('Trace', () => {
  const tmpDirs: string[] = []
  async function makeTmpDir() {
    const dir = await mkdtemp(join(tmpdir(), 'json-reporter'))
    tmpDirs.push(dir)
    return dir
  }

  // Reporters created by a test hold a descriptor on their trace file until
  // closed. `closeAllTraces` only reaches the global reporter, so these have
  // to be tracked separately or cleanup cannot remove their directory.
  const reporters: Reporter[] = []
  function makeJsonReporter(...args: Parameters<typeof createJsonReporter>) {
    const reporter = createJsonReporter(...args)
    reporters.push(reporter)
    return reporter
  }

  beforeEach(() => {
    initializeTraceState({
      lastId: 0,
      shouldSaveTraceEvents: true,
    })
    clearTraceEvents()
    // `traceGlobals` outlives each test, so reset what these tests set.
    setGlobal('distDir', undefined)
    setGlobal('phase', undefined)
  })

  afterAll(async () => {
    // Windows refuses to remove a directory containing an open file, so every
    // trace file handle has to go first -- the global reporter's and the ones
    // the tests created themselves.
    closeAllTraces()
    for (const reporter of reporters.splice(0)) {
      reporter.close?.()
    }
    await Promise.all(
      tmpDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))
    )
  })

  describe('Tracer', () => {
    it('delivers raw completion data once to a non-file consumer', () => {
      let id = 0
      const onEnd = jest.fn()
      const span = new RecordingSpan({
        name: 'parent',
        hooks: {
          nextId: () => ++id,
          monotonicNow: jest
            .fn(() => BigInt(97))
            .mockReturnValueOnce(BigInt(7)),
          wallNow: () => 1_800_000_000_001,
          onEnd,
        },
        startTime: BigInt(3),
        wallStartTimeMs: 1_800_000_000_000,
      })
      const child = span.traceChild('child', { initial: true })
      const error = new Error('child failed')

      expect(() =>
        child.traceFn(() => {
          throw error
        })
      ).toThrow(error)
      child.stop()
      span.stop(BigInt(189))
      span.stop()

      expect(onEnd).toHaveBeenCalledTimes(2)
      expect(onEnd).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'child',
          parentId: span.getId(),
          startTime: BigInt(7),
          endTime: BigInt(97),
          wallStartTimeMs: 1_800_000_000_001,
          attributes: { initial: true },
          failed: true,
        })
      )
      expect(onEnd).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'parent', failed: false })
      )
      expect(getTraceEvents()).toEqual([])
    })

    it('compares the truncated duration to the file threshold strictly', async () => {
      const key = 'NEXT_TRACE_SPAN_THRESHOLD_MS'
      const previous = process.env[key]
      try {
        process.env[key] = '1'
        await jest.isolateModulesAsync(async () => {
          const isolated = await import('./trace')
          isolated.initializeTraceState({
            lastId: 0,
            shouldSaveTraceEvents: true,
          })
          const timing = { startTime: BigInt(0), wallStartTimeMs: 0 }
          isolated
            .trace('at threshold', undefined, undefined, timing)
            .stop(BigInt(1_000_999))
          isolated
            .trace('over threshold', undefined, undefined, timing)
            .stop(BigInt(1_001_000))
          expect(isolated.getTraceEvents()).toMatchObject([
            { name: 'over threshold', id: 2, duration: 1_001 },
          ])
        })
      } finally {
        if (previous === undefined) delete process.env[key]
        else process.env[key] = previous
      }
    })

    it('rejects durations too large for the file format without reporting', () => {
      const span = trace('too long', undefined, undefined, {
        startTime: BigInt(0),
        wallStartTimeMs: 0,
      })
      const duration = BigInt(Number.MAX_SAFE_INTEGER) + BigInt(1)
      expect(() => span.stop(duration * BigInt(1_000))).toThrow(
        /duration is too long/i
      )
      span.stop()
      expect(getTraceEvents()).toEqual([])
    })

    it('keeps explicit monotonic timing separate from the wall clock', () => {
      const span = trace('monotonic', undefined, undefined, {
        startTime: BigInt(123_456_789),
        wallStartTimeMs: 1_800_000_000_000,
      })
      span.stop(BigInt(123_462_788))
      span.stop()
      expect(getTraceEvents()).toMatchObject([
        { timestamp: 123_456, duration: 5, startTime: 1_800_000_000_000 },
      ])
    })

    it('pairs local clocks using the shortest sample within bounded retries', () => {
      const hrtime = jest
        .spyOn(process.hrtime, 'bigint')
        .mockReturnValueOnce(BigInt(1_000_000_000))
        .mockReturnValueOnce(BigInt(1_050_000_000))
        .mockReturnValueOnce(BigInt(1_100_000_000))
        .mockReturnValueOnce(BigInt(1_120_000_000))
        .mockReturnValueOnce(BigInt(1_200_000_000))
        .mockReturnValueOnce(BigInt(1_230_000_000))
      const wallTime = jest
        .spyOn(Date, 'now')
        .mockReturnValueOnce(1_700_000_000_050)
        .mockReturnValueOnce(1_700_000_000_120)
        .mockReturnValueOnce(1_700_000_000_230)
      try {
        const span = trace('interrupted capture', undefined, undefined, {
          reportToOtel: true,
        })
        span.stop(BigInt(1_100_000_000))
        expect(getTraceEvents()).toMatchObject([
          {
            timestamp: 1_100_000,
            startTime: 1_700_000_000_120,
            duration: 0,
          },
        ])
        expect(hrtime).toHaveBeenCalledTimes(6)
        expect(wallTime).toHaveBeenCalledTimes(3)
      } finally {
        hrtime.mockRestore()
        wallTime.mockRestore()
      }
    })

    it('keeps completed observations on the local clock after descheduling', () => {
      const epoch = BigInt(1_700_000_000_000_000_000)
      let monotonic = BigInt(5_000_000_000)
      let wallTimeMs = 1_700_000_000_000
      const hrtime = jest
        .spyOn(process.hrtime, 'bigint')
        .mockImplementation(() => monotonic)
      const wallTime = jest
        .spyOn(Date, 'now')
        .mockImplementationOnce(() => {
          monotonic += BigInt(50_000_000)
          wallTimeMs += 50
          return wallTimeMs
        })
        .mockImplementation(() => wallTimeMs)
      try {
        recordSpan({
          name: 'completed native observation',
          startTime: epoch - BigInt(15_000_000),
          endTime: epoch,
        })
        expect(getTraceEvents()).toMatchObject([
          {
            name: 'completed native observation',
            timestamp: 4_985_000,
            startTime: 1_699_999_999_985,
            duration: 15_000,
          },
        ])
      } finally {
        hrtime.mockRestore()
        wallTime.mockRestore()
      }
    })

    it('backdates both clocks for a selected span with a wall-only start', () => {
      const now = 1_800_000_000_000
      const wall = jest.spyOn(Date, 'now').mockReturnValue(now)
      const monotonic = jest
        .spyOn(process.hrtime, 'bigint')
        .mockReturnValue(BigInt(1_000_000_000))
      try {
        trace('process session', undefined, undefined, {
          wallStartTimeMs: now - 50,
          reportToOtel: true,
        }).stop()
        expect(getTraceEvents()).toMatchObject([
          {
            name: 'process session',
            startTime: now - 50,
            timestamp: 950_000,
            duration: 50_000,
          },
        ])
      } finally {
        monotonic.mockRestore()
        wall.mockRestore()
      }
    })

    it('records a backdated child under its numeric parent', () => {
      const now = 1_800_000_000_000
      const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(now)
      const clockSpy = jest
        .spyOn(process.hrtime, 'bigint')
        .mockReturnValue(BigInt(1_000_000_000))
      try {
        const parent = trace('parent')
        const start = BigInt(now - 10) * BigInt(1_000_000)
        parent.manualTraceChild('child', start, start + BigInt(5_999), {
          modules: ['one', 'two'],
        })
        expect(getTraceEvents()).toMatchObject([
          {
            name: 'child',
            parentId: parent.getId(),
            timestamp: 990_000,
            startTime: now - 10,
            duration: 5,
            tags: { modules: ['one', 'two'] },
          },
        ])
      } finally {
        clockSpy.mockRestore()
        nowSpy.mockRestore()
      }
    })

    it.each(['sync', 'async'])(
      'preserves the original %s trace error',
      async (mode) => {
        const tmpDir = await makeTmpDir()
        setGlobal('distDir', tmpDir)
        setGlobal('phase', 'anything')

        const error = new Error()
        Object.defineProperty(error, 'message', {
          get() {
            throw new Error('Cannot read the error message')
          },
        })
        const fail = (span: Span) => {
          span.setAttribute('before-error', true)
          throw error
        }

        const span = trace('failed-span')
        let received: unknown
        try {
          if (mode === 'sync') {
            span.traceFn(fail)
          } else {
            await span.traceAsyncFn(async (child) => fail(child))
          }
        } catch (caught) {
          received = caught
        }
        // Compare identity without asking Jest to format the unreadable error.
        expect(received === error).toBe(true)

        span.setAttribute('late', true)
        span.stop()
        expect(getTraceEvents()).toMatchObject([
          {
            name: 'failed-span',
            tags: { failed: true, 'before-error': true, late: true },
          },
        ])
        flushAllTraces()
        const serializedTraces = readSpans(join(tmpDir, 'trace'))
        expect(serializedTraces).toMatchObject([
          { name: 'failed-span', tags: { failed: true, 'before-error': true } },
        ])
        expect(serializedTraces[0].tags).not.toHaveProperty('late')
      }
    )

    it('traces a block of code', async () => {
      const tmpDir = await makeTmpDir()
      setGlobal('distDir', tmpDir)
      setGlobal('phase', 'anything')

      const root = trace('root-span', undefined, {
        'some-tag': 'some-value',
      })
      expect(root.traceChild('child-span').traceFn(() => null)).toBeNull()
      await expect(
        root.traceChild('async-child-span').traceAsyncFn(async () => {
          const delayedPromise = new Promise<string>((resolve) => {
            setTimeout(() => resolve('done'), 100)
          })
          return await delayedPromise
        })
      ).resolves.toBe('done')
      root.stop()
      const traceEvents = getTraceEvents()
      expect(traceEvents.length).toEqual(3)
      expect(traceEvents[0].name).toEqual('child-span')
      expect(traceEvents[1].name).toEqual('async-child-span')
      expect(traceEvents[2].name).toEqual('root-span')

      // Check that the serialized .next/trace file looks correct.
      flushAllTraces()
      const serializedTraces = readSpans(join(tmpDir, 'trace'))
      expect(serializedTraces).toMatchObject([
        {
          id: 2,
          name: 'child-span',
          parentId: 1,
          startTime: expect.any(Number),
          timestamp: expect.any(Number),
          duration: expect.any(Number),
          tags: {},
        },
        {
          id: 3,
          name: 'async-child-span',
          parentId: 1,
          startTime: expect.any(Number),
          timestamp: expect.any(Number),
          duration: expect.any(Number),
          tags: {},
        },
        {
          id: 1,
          name: 'root-span',
          startTime: expect.any(Number),
          timestamp: expect.any(Number),
          duration: expect.any(Number),
          tags: {
            'some-tag': 'some-value',
          },
        },
      ])
    })

    it('records manualTraceChild spans with their own start time', () => {
      const root = trace('root-span')
      // A span that started one minute ago and ran for 1.5s, as happens when
      // the event is only recorded after the work completes (e.g. Turbopack
      // compilation events forwarded from Rust).
      const startMs = Date.now() - 60_000
      const stopMs = startMs + 1500
      const msToNs = (ms: number) => BigInt(ms) * BigInt(1_000_000)
      root.manualTraceChild('manual-child', msToNs(startMs), msToNs(stopMs))
      root.stop()

      const events = getTraceEvents()
      const child = events.find((e) => e.name === 'manual-child')
      expect(child).toBeDefined()
      // startTime must be the span's actual start, not the time the event was
      // recorded (which is when manualTraceChild is called).
      expect(child!.startTime).toEqual(startMs)
      expect(child!.duration).toEqual(1_500_000)
    })

    // A reporter can flush more than once, so every flush must leave the file
    // usable.
    it('writes buffered spans on each flush', async () => {
      const tmpDir = await makeTmpDir()
      setGlobal('distDir', tmpDir)
      setGlobal('phase', PHASE_PRODUCTION_BUILD)
      const reporter = makeJsonReporter({
        filename: 'trace',
        sizeLimit: Infinity,
      })
      const file = join(tmpDir, 'trace')

      reporter.report(traceEvent('first'))
      reporter.flushAll()
      expect(readSpanNames(file)).toEqual(['first'])

      // A flush with nothing buffered is harmless.
      reporter.report(traceEvent('second'))
      reporter.flushAll()
      reporter.flushAll()
      expect(readSpanNames(file)).toEqual(['first', 'second'])
    })

    // The dev server records spans before it cleans its dist dir. Holding a
    // descriptor across that clean would leave it pointing at an unlinked
    // inode -- writes still succeed, so the trace silently never appears on
    // disk. Staying closed until there is something to write avoids it.
    it('does not touch the filesystem until the first flush', async () => {
      const tmpDir = await makeTmpDir()
      const distDir = join(tmpDir, 'dist')
      setGlobal('distDir', distDir)
      setGlobal('phase', PHASE_DEVELOPMENT_SERVER)
      const reporter = makeJsonReporter({
        filename: 'trace',
        sizeLimit: Infinity,
      })

      reporter.report(traceEvent('buffered'))
      // Buffered only: neither the dist dir nor the file exists yet, so a
      // clean at this point has nothing to unlink.
      expect(fs.existsSync(distDir)).toBe(false)

      reporter.flushAll()
      expect(readSpanNames(join(distDir, 'trace'))).toEqual(['buffered'])
    })

    it('flushes dev batches from the first event without delaying later batches', async () => {
      const dir = await makeTmpDir()
      const file = join(dir, 'trace')
      setGlobal('distDir', dir)
      setGlobal('phase', PHASE_DEVELOPMENT_SERVER)
      const reporter = makeJsonReporter({
        filename: 'trace',
        sizeLimit: Infinity,
      })

      jest.useFakeTimers()
      try {
        reporter.report(traceEvent('startup'))
        jest.advanceTimersByTime(5000)
        expect(fs.existsSync(file)).toBe(false)

        reporter.setDevFlushEnabled(true)
        jest.advanceTimersByTime(900)
        reporter.report(traceEvent('later'))
        expect(fs.existsSync(file)).toBe(false)
        jest.advanceTimersByTime(100)
        expect(readSpanNames(file)).toEqual(['startup', 'later'])

        reporter.report(traceEvent('new batch'))
        jest.advanceTimersByTime(1000)
        expect(readSpanNames(file)).toEqual(['startup', 'later', 'new batch'])
      } finally {
        reporter.close?.()
        jest.useRealTimers()
      }
    })

    it('cancels dev deadlines after flushing, replacing or closing output', async () => {
      const first = await makeTmpDir()
      const second = await makeTmpDir()
      setGlobal('distDir', first)
      setGlobal('phase', PHASE_DEVELOPMENT_SERVER)
      const reporter = makeJsonReporter({
        filename: 'trace',
        sizeLimit: Infinity,
      })

      jest.useFakeTimers()
      try {
        reporter.setDevFlushEnabled(true)
        reporter.report(traceEvent('explicit'))
        reporter.flushAll()
        expect(jest.getTimerCount()).toBe(0)
        reporter.report(traceEvent('capacity'))
        const oversized = 'a'.repeat(20 * 1024)
        reporter.report(traceEvent(oversized))
        expect(jest.getTimerCount()).toBe(0)
        reporter.report(traceEvent('old output'))
        setGlobal('distDir', second)
        reporter.report(traceEvent('new output'))
        expect(readSpanNames(join(first, 'trace'))).toEqual([
          'explicit',
          'capacity',
          oversized,
          'old output',
        ])
        expect(jest.getTimerCount()).toBe(1)
        reporter.close?.()
        expect(jest.getTimerCount()).toBe(0)
        expect(readSpanNames(join(second, 'trace'))).toEqual(['new output'])
      } finally {
        reporter.close?.()
        jest.useRealTimers()
      }
    })

    it('does not time-flush production traces', async () => {
      const dir = await makeTmpDir()
      setGlobal('distDir', dir)
      setGlobal('phase', PHASE_PRODUCTION_BUILD)
      const reporter = makeJsonReporter({
        filename: 'trace',
        sizeLimit: Infinity,
      })
      jest.useFakeTimers()
      try {
        reporter.setDevFlushEnabled(true)
        reporter.report(traceEvent('build'))
        jest.advanceTimersByTime(5000)
        expect(fs.existsSync(join(dir, 'trace'))).toBe(false)
        reporter.flushAll()
        expect(readSpanNames(join(dir, 'trace'))).toEqual(['build'])
      } finally {
        reporter.close?.()
        jest.useRealTimers()
      }
    })

    it('flushes on its own once the buffer fills', async () => {
      const tmpDir = await makeTmpDir()
      setGlobal('distDir', tmpDir)
      setGlobal('phase', PHASE_PRODUCTION_BUILD)
      const reporter = makeJsonReporter({
        filename: 'trace',
        sizeLimit: Infinity,
      })
      const file = join(tmpDir, 'trace')

      // Each event encodes to ~100 bytes, so this far exceeds the buffer.
      for (let i = 0; i < 2000; i++) {
        reporter.report(traceEvent(`span-${i}`))
      }
      expect(readSpanNames(file).length).toBeGreaterThan(0)

      reporter.flushAll()
      expect(readSpanNames(file).length).toBe(2000)
    })

    it('truncates in production but appends in development', async () => {
      const tmpDir = await makeTmpDir()
      setGlobal('distDir', tmpDir)
      const file = join(tmpDir, 'trace')

      setGlobal('phase', PHASE_PRODUCTION_BUILD)
      const build = makeJsonReporter({
        filename: 'trace',
        sizeLimit: Infinity,
      })
      build.report(traceEvent('from-build'))
      build.flushAll()
      expect(readSpanNames(file)).toEqual(['from-build'])

      // A second production reporter starts the file over.
      const rebuild = makeJsonReporter({
        filename: 'trace',
        sizeLimit: Infinity,
      })
      rebuild.report(traceEvent('from-rebuild'))
      rebuild.flushAll()
      expect(readSpanNames(file)).toEqual(['from-rebuild'])

      // Dev keeps accumulating across sessions instead.
      setGlobal('phase', PHASE_DEVELOPMENT_SERVER)
      const dev = makeJsonReporter({ filename: 'trace', sizeLimit: Infinity })
      dev.report(traceEvent('from-dev'))
      dev.flushAll()
      expect(readSpanNames(file)).toEqual(['from-rebuild', 'from-dev'])
    })

    // The limit is counted in UTF-8 bytes: counting UTF-16 code units instead
    // lets a non-ASCII trace reach ~3x the configured cap.
    it('starts the file over once it exceeds the size limit', async () => {
      const tmpDir = await makeTmpDir()
      setGlobal('distDir', tmpDir)
      setGlobal('phase', PHASE_PRODUCTION_BUILD)
      const file = join(tmpDir, 'trace')

      // 200 CJK characters: 200 code units, but 600 UTF-8 bytes, so a limit
      // of 1024 fits one of these lines and not two.
      const first = '第'.repeat(200)
      const second = '弐'.repeat(200)
      const limit = 1024
      const reporter = makeJsonReporter({
        filename: 'trace',
        sizeLimit: limit,
      })

      reporter.report(traceEvent(first))
      reporter.flushAll()
      expect(readSpanNames(file)).toEqual([first])

      reporter.report(traceEvent(second))
      reporter.flushAll()
      expect(readSpanNames(file)).toEqual([second])
      expect(
        Buffer.byteLength(readFileSync(file, 'utf-8'), 'utf8')
      ).toBeLessThanOrEqual(limit)
    })

    // A truncated batch fails quietly: the last line has no newline, so
    // readers skip it and those spans simply vanish.
    it('writes complete batches at every buffer boundary', async () => {
      const tmpDir = await makeTmpDir()
      setGlobal('distDir', tmpDir)
      setGlobal('phase', PHASE_PRODUCTION_BUILD)

      // Equal-sized events tile the buffer, so each length puts a batch
      // boundary at a different offset. Sweeping rather than picking one
      // length because the encoded size shifts with `traceId` ($TRACE_ID).
      // 200 events of any of these sizes overflows the buffer several times.
      for (let length = 100; length < 260; length++) {
        const reporter = makeJsonReporter({
          filename: `trace-${length}`,
          sizeLimit: Infinity,
        })
        const names: string[] = []
        for (let i = 0; i < 200; i++) {
          const name = 'n'.repeat(length)
          names.push(name)
          reporter.report(traceEvent(name))
        }
        reporter.flushAll()

        const written = join(tmpDir, `trace-${length}`)
        expect(readFileSync(written, 'utf-8').endsWith(']\n')).toBe(true)
        expect(readSpanNames(written)).toEqual(names)
      }
    })

    it('writes an event too large to buffer', async () => {
      const tmpDir = await makeTmpDir()
      setGlobal('distDir', tmpDir)
      setGlobal('phase', PHASE_PRODUCTION_BUILD)
      const reporter = makeJsonReporter({
        filename: 'trace',
        sizeLimit: Infinity,
      })
      const file = join(tmpDir, 'trace')

      // Far larger than the buffer.
      const huge = 'x'.repeat(100 * 1024)
      reporter.report(traceEvent('before-huge'))
      reporter.report(traceEvent(huge))
      reporter.report(traceEvent('after-huge'))
      reporter.flushAll()

      expect(readSpanNames(file)).toEqual(['before-huge', huge, 'after-huge'])
    })

    // `Buffer.write` stops at the last whole character, so an event that
    // overruns the buffer reports a count short of the capacity. Treating
    // that as complete stores a JSON string with no closing quote, which
    // breaks the whole line.
    it('never stores a partially encoded multi-byte event', async () => {
      const tmpDir = await makeTmpDir()
      setGlobal('distDir', tmpDir)
      setGlobal('phase', PHASE_PRODUCTION_BUILD)

      // Sweep name lengths so events land at every offset relative to the
      // buffer boundary, mixing 1-, 3- and 4-byte characters.
      for (let length = 1; length < 120; length++) {
        const reporter = makeJsonReporter({
          filename: `trace-${length}`,
          sizeLimit: Infinity,
        })
        const names: string[] = []
        for (let i = 0; i < 400; i++) {
          const name = `${'第'.repeat(length)}😀${'a'.repeat(i % 7)}`
          names.push(name)
          reporter.report(traceEvent(name))
        }
        reporter.flushAll()

        expect(readSpanNames(join(tmpDir, `trace-${length}`))).toEqual(names)
      }
    })

    // Tracing is diagnostic: a full disk should cost spans, not the build.
    it('keeps tracing when a write fails', async () => {
      const tmpDir = await makeTmpDir()
      setGlobal('distDir', tmpDir)
      setGlobal('phase', PHASE_PRODUCTION_BUILD)
      const reporter = makeJsonReporter({
        filename: 'trace',
        sizeLimit: Infinity,
      })
      const file = join(tmpDir, 'trace')

      reporter.report(traceEvent('before-failure'))
      reporter.flushAll()

      const writeSync = jest.spyOn(fs, 'writeSync').mockImplementation(() => {
        throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' })
      })
      const consoleLog = jest.spyOn(console, 'log').mockImplementation(() => {})
      try {
        reporter.report(traceEvent('during-failure'))
        expect(() => reporter.flushAll()).not.toThrow()
        expect(consoleLog).toHaveBeenCalled()
      } finally {
        consoleLog.mockRestore()
        writeSync.mockRestore()
      }

      reporter.report(traceEvent('after-failure'))
      reporter.flushAll()
      expect(readSpanNames(file)).toEqual(['before-failure', 'after-failure'])
    })
  })

  describe('Worker', () => {
    it('exports and initializes trace state', () => {
      const root = trace('root-span')
      expect(root.getId()).toEqual(1)
      const traceState = exportTraceState()
      expect(traceState.lastId).toEqual(1)
      initializeTraceState({
        lastId: 101,
      })
      const span = trace('another-span')
      expect(span.getId()).toEqual(102)
    })

    it('trace data is serializable to a worker', async () => {
      const root = trace('root-span')
      root.traceChild('child-span').traceFn(() => null)
      root.stop()
      const traceEvents = getTraceEvents()
      expect(traceEvents.length).toEqual(2)
      // This is a proxy check to make sure the object would be serializable
      // to a worker. It will fail if the data contains some unserializable
      // objects like BigInt.
      const clone = JSON.parse(JSON.stringify(traceEvents))
      expect(clone).toEqual(traceEvents)
    })

    it('correctly reports trace data from multiple workers', () => {
      // This test simulates workers creating traces and propagating them
      // back to the main process for recording. It doesn't use
      // actual workers since they are more difficult to set up in tests.
      initializeTraceState({
        lastId: 5,
        defaultParentSpanId: 1,
        shouldSaveTraceEvents: true,
      })
      const worker1Span = trace('worker1')
      worker1Span.traceChild('webpack-compilation1').traceFn(() => null)
      worker1Span.stop()
      const worker1Traces = getTraceEvents()
      expect(worker1Traces.length).toEqual(2)

      // Repeat for a second worker.
      clearTraceEvents()
      initializeTraceState({
        lastId: 10,
        defaultParentSpanId: 1,
        shouldSaveTraceEvents: true,
      })
      const worker2Span = trace('worker2')
      worker2Span.traceChild('webpack-compilation2').traceFn(() => null)
      worker2Span.stop()
      const worker2Traces = getTraceEvents()
      expect(worker2Traces.length).toEqual(2)

      // Now simulate the traces in the main process and record the traces
      // from each worker.
      clearTraceEvents()
      initializeTraceState({
        lastId: 0,
        shouldSaveTraceEvents: true,
      })
      const root = trace('next-build')
      root.traceChild('some-child-span').traceFn(() => null)
      recordTraceEvents(worker1Traces)
      expect(exportTraceState().lastId).toEqual(8)
      recordTraceEvents(worker2Traces)
      expect(exportTraceState().lastId).toEqual(13)
      root.traceChild('another-child-span').traceFn(() => null)
      root.stop()

      // Check that the final output looks correct.
      const allTraces = getTraceEvents()
      expect(allTraces.length).toEqual(7)
      const firstSpan = allTraces[0]
      expect(firstSpan.name).toEqual('some-child-span')
      expect(firstSpan.id).toEqual(2)
      expect(firstSpan.parentId).toEqual(1)

      const worker1Child = allTraces[1]
      expect(worker1Child.name).toEqual('webpack-compilation1')
      expect(worker1Child.id).toEqual(7)
      expect(worker1Child.parentId).toEqual(6)
      const worker1Root = allTraces[2]
      expect(worker1Root.name).toEqual('worker1')
      expect(worker1Root.id).toEqual(6)
      expect(worker1Root.parentId).toEqual(1)

      const worker2Child = allTraces[3]
      expect(worker2Child.name).toEqual('webpack-compilation2')
      expect(worker2Child.id).toEqual(12)
      expect(worker2Child.parentId).toEqual(11)
      const worker2Root = allTraces[4]
      expect(worker2Root.name).toEqual('worker2')
      expect(worker2Root.id).toEqual(11)
      expect(worker2Root.parentId).toEqual(1)

      const lastChildSpan = allTraces[5]
      expect(lastChildSpan.name).toEqual('another-child-span')
      expect(lastChildSpan.id).toEqual(14)
      expect(lastChildSpan.parentId).toEqual(1)

      const rootSpan = allTraces[6]
      expect(rootSpan.name).toEqual('next-build')
      expect(rootSpan.id).toEqual(1)
      expect(rootSpan.parentId).toBeUndefined()
    })
  })
})
