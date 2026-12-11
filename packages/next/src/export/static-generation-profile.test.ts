import fs from 'fs'
import os from 'os'
import path from 'path'
import type { IncrementalCache } from '../server/lib/incremental-cache'
import type { getStaticGenerationProfiler } from './static-generation-profile'
import {
  getStaticGenerationProfileDir,
  prepareStaticGenerationProfile,
  readProfileRecords,
  STATIC_GENERATION_PROFILE_ENV,
  summarizeStaticGenerationProfile,
  writeStaticGenerationSummary,
  type ProfileRecord,
} from './static-generation-profile'

const page = (
  workerId: string,
  start: number,
  end: number,
  phase: 'initial' | 'final' = 'initial'
): ProfileRecord => ({
  type: 'page',
  workerId,
  phase,
  page: '/p',
  start,
  end,
  ok: true,
  inFlightAtStart: 0,
})

const sample = (
  workerId: string,
  t: number,
  activeMs: number,
  idleMs: number
): ProfileRecord => ({
  type: 'sample',
  workerId,
  t,
  activeMs,
  idleMs,
  rss: 100,
  heapUsed: 50,
  inFlight: 1,
})

describe('summarizeStaticGenerationProfile', () => {
  it('returns null without pages', () => {
    expect(summarizeStaticGenerationProfile([])).toBeNull()
  })

  it('reports the tail spread and per-worker idle time', () => {
    const summary = summarizeStaticGenerationProfile([
      // w1 renders for the whole window, fully CPU bound.
      page('w1', 0, 500),
      page('w1', 500, 1000),
      sample('w1', 500, 500, 0),
      sample('w1', 1000, 500, 0),
      // w2 finishes after 400ms, and spends half of that waiting on I/O.
      page('w2', 0, 400),
      sample('w2', 400, 200, 200),
      sample('w2', 1000, 0, 600),
      {
        type: 'call',
        workerId: 'w2',
        phase: 'initial',
        start: 0,
        end: 400,
        pages: 1,
        fetchHits: 3,
        fetchMisses: 1,
      },
    ])!

    expect(summary.pages).toBe(3)
    expect(summary.windowMs).toBe(1000)
    expect(summary.tailSpreadMs).toBe(600)
    expect(summary.tailSpreadPct).toBe(60)
    expect(summary.fetchHitRate).toBe(0.75)

    const [w1, w2] = summary.perWorker
    expect(w1).toMatchObject({
      workerId: 'w1',
      cpuActivePct: 100,
      noWorkPct: 0,
      idlePct: 0,
    })
    expect(w2).toMatchObject({
      workerId: 'w2',
      cpuActivePct: 20,
      noWorkPct: 60,
      ioWaitPct: 20,
      idlePct: 80,
      finishOffsetMs: 400,
    })
  })

  it('reports phases separately', () => {
    const summary = summarizeStaticGenerationProfile([
      page('w1', 0, 100, 'initial'),
      page('w2', 0, 300, 'initial'),
      page('w1', 400, 500, 'final'),
    ])!
    expect(summary.phases).toEqual([
      { phase: 'initial', pages: 2, windowMs: 300, tailSpreadMs: 200 },
      { phase: 'final', pages: 1, windowMs: 100, tailSpreadMs: 0 },
    ])
  })

  it('handles more pages than fit in a function call', () => {
    const records: ProfileRecord[] = []
    for (let i = 0; i < 300_000; i++) {
      records.push(page(i % 2 ? 'w1' : 'w2', i, i + 10))
    }
    const summary = summarizeStaticGenerationProfile(records)!
    expect(summary.pages).toBe(300_000)
    expect(summary.windowMs).toBe(300_009)
  })
})

describe('StaticGenerationProfiler', () => {
  const originalEnv = process.env[STATIC_GENERATION_PROFILE_ENV]
  let distDir: string
  let profiler: NonNullable<ReturnType<typeof getStaticGenerationProfiler>>

  beforeEach(() => {
    distDir = fs.mkdtempSync(path.join(os.tmpdir(), 'static-gen-profile-'))
    process.env[STATIC_GENERATION_PROFILE_ENV] = '1'
    jest.isolateModules(() => {
      const enabledProfiler = (
        require('./static-generation-profile') as typeof import('./static-generation-profile')
      ).getStaticGenerationProfiler()
      if (!enabledProfiler) {
        throw new Error('Expected static generation profiling to be enabled')
      }
      profiler = enabledProfiler
    })
  })

  afterEach(() => {
    jest.useRealTimers()
    if (originalEnv === undefined) {
      delete process.env[STATIC_GENERATION_PROFILE_ENV]
    } else {
      process.env[STATIC_GENERATION_PROFILE_ENV] = originalEnv
    }
    fs.rmSync(distDir, { recursive: true, force: true })
  })

  it('records the final interval of a call that ends before the next tick', () => {
    const call = profiler.beginCall(distDir)
    const started = profiler.beginPage()
    // Busy for well under the 100ms sampling interval.
    const until = Date.now() + 30
    while (Date.now() < until) {}
    profiler.endPage(started, {
      phase: 'initial',
      page: '/p',
      result: undefined,
    })
    call.end('initial', 1)

    const records = readProfileRecords(getStaticGenerationProfileDir(distDir))
    const samples = records.filter((r) => r.type === 'sample')
    expect(samples.length).toBeGreaterThan(0)
    const summary = summarizeStaticGenerationProfile(records)!
    expect(summary.perWorker[0].peakRss).toBeGreaterThan(0)
    expect(summary.perWorker[0].cpuActivePct).toBeGreaterThan(50)
  })

  it('samples between calls until the last page finishes', () => {
    jest.useFakeTimers()
    const call = profiler.beginCall(distDir)
    const started = profiler.beginPage()
    call.end('initial', 1)

    jest.advanceTimersByTime(250)
    expect(jest.getTimerCount()).toBe(1)
    profiler.endPage(started, {
      phase: 'initial',
      page: '/p',
      result: undefined,
    })
    expect(jest.getTimerCount()).toBe(0)

    const records = readProfileRecords(getStaticGenerationProfileDir(distDir))
    const callIndex = records.findIndex((record) => record.type === 'call')
    expect(records.slice(callIndex + 1)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'sample', inFlight: 1 }),
        expect.objectContaining({ type: 'page', page: '/p' }),
      ])
    )

    jest.advanceTimersByTime(250)
    profiler.beginCall(distDir).end('final', 0)
    expect(jest.getTimerCount()).toBe(0)
    const finalRecords = readProfileRecords(
      getStaticGenerationProfileDir(distDir)
    )
    expect(
      finalRecords.slice(records.length).map((record) => record.type)
    ).toEqual(['sample', 'call'])
  })

  it('counts fetch lookups that finish between calls exactly once', async () => {
    const hit = { value: {}, isStale: false }
    const cache = { get: jest.fn().mockResolvedValue(hit) }
    const originalGet = cache.get
    profiler.instrumentIncrementalCache(cache as unknown as IncrementalCache)

    const first = profiler.beginCall(distDir)
    const started = profiler.beginPage()
    await cache.get('first', { kind: 'FETCH' })

    // Adaptive pages keep rendering after their scheduling step returns.
    let resolveHit!: (value: typeof hit) => void
    originalGet.mockImplementationOnce(
      () => new Promise((resolve) => (resolveHit = resolve))
    )
    const pendingHit = cache.get('pending', { kind: 'FETCH' })
    first.end('initial', 1)
    resolveHit(hit)
    await pendingHit
    originalGet.mockResolvedValueOnce(null)
    await cache.get('missing', { kind: 'FETCH' })

    const second = profiler.beginCall(distDir)
    originalGet.mockResolvedValueOnce({ value: {}, isStale: true })
    await cache.get('stale', { kind: 'FETCH' })
    profiler.endPage(started, {
      phase: 'initial',
      page: '/p',
      result: undefined,
    })
    second.end('initial', 0)
    profiler.beginCall(distDir).end('final', 0)

    const records = readProfileRecords(getStaticGenerationProfileDir(distDir))
    expect(records.filter((r) => r.type === 'call')).toMatchObject([
      { phase: 'initial', pages: 1, fetchHits: 1, fetchMisses: 0 },
      { phase: 'initial', pages: 0, fetchHits: 1, fetchMisses: 2 },
      { phase: 'final', pages: 0, fetchHits: 0, fetchMisses: 0 },
    ])
    expect(summarizeStaticGenerationProfile(records)).toMatchObject({
      fetchHits: 2,
      fetchMisses: 2,
      fetchHitRate: 0.5,
    })
  })

  it('writes owner-only profile files and directories', () => {
    if (process.platform === 'win32') return

    const call = profiler.beginCall(distDir)
    const started = profiler.beginPage()
    profiler.endPage(started, {
      phase: 'initial',
      page: '/p',
      result: undefined,
    })
    call.end('initial', 1)

    const dir = getStaticGenerationProfileDir(distDir)
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700)
    for (const file of fs.readdirSync(dir)) {
      expect(fs.statSync(path.join(dir, file)).mode & 0o777).toBe(0o600)
    }
  })

  it('tightens permissions on pre-existing profile directories', () => {
    if (process.platform === 'win32') return

    const dir = getStaticGenerationProfileDir(distDir)
    fs.mkdirSync(dir, { recursive: true, mode: 0o755 })
    fs.chmodSync(dir, 0o755)
    fs.chmodSync(path.dirname(dir), 0o755)

    const call = profiler.beginCall(distDir)
    call.end('initial', 0)

    expect(fs.statSync(path.dirname(dir)).mode & 0o777).toBe(0o700)
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700)
  })

  it('does not follow a symlink when appending a profile', () => {
    if (process.platform === 'win32') return

    const dir = getStaticGenerationProfileDir(distDir)
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    const target = path.join(distDir, 'target.jsonl')
    fs.writeFileSync(target, 'unchanged')
    fs.symlinkSync(target, path.join(dir, `worker-${process.pid}.jsonl`))

    const call = profiler.beginCall(distDir)
    const started = profiler.beginPage()
    profiler.endPage(started, {
      phase: 'initial',
      page: '/p',
      result: undefined,
    })
    call.end('initial', 1)

    expect(fs.readFileSync(target, 'utf8')).toBe('unchanged')
  })

  it('does not follow a symlinked profile directory when appending', () => {
    if (process.platform === 'win32') return

    const diagnosticsDir = path.join(distDir, 'diagnostics')
    const target = path.join(distDir, 'target')
    fs.mkdirSync(diagnosticsDir)
    fs.mkdirSync(target)
    fs.symlinkSync(target, getStaticGenerationProfileDir(distDir))

    const call = profiler.beginCall(distDir)
    call.end('initial', 0)

    expect(fs.readdirSync(target)).toEqual([])
  })

  it('lets an explicit disabled decision override the environment', () => {
    process.env[STATIC_GENERATION_PROFILE_ENV] = '1'
    jest.isolateModules(() => {
      const profile =
        require('./static-generation-profile') as typeof import('./static-generation-profile')
      expect(profile.isStaticGenerationProfileEnabled()).toBe(true)
      expect(profile.getStaticGenerationProfiler(false)).toBeUndefined()
      expect(profile.getStaticGenerationProfiler(true)).toBeDefined()
    })
  })

  it('does not read records through a symlinked file', () => {
    if (process.platform === 'win32') return

    const dir = getStaticGenerationProfileDir(distDir)
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    const target = path.join(distDir, 'target.jsonl')
    fs.writeFileSync(
      target,
      JSON.stringify({
        type: 'page',
        workerId: 'worker-1',
        phase: 'initial',
        page: '/p',
        start: 0,
        end: 1,
        ok: true,
        inFlightAtStart: 0,
      }) + '\n'
    )
    fs.symlinkSync(target, path.join(dir, 'worker-1.jsonl'))

    expect(readProfileRecords(dir)).toEqual([])
  })
})

describe('prepareStaticGenerationProfile', () => {
  let distDir: string

  beforeEach(() => {
    distDir = fs.mkdtempSync(path.join(os.tmpdir(), 'static-gen-profile-'))
  })

  afterEach(() => {
    jest.restoreAllMocks()
    fs.rmSync(distDir, { recursive: true, force: true })
  })

  it('removes stale artifacts when profiling is disabled', () => {
    const profileDir = getStaticGenerationProfileDir(distDir)
    fs.mkdirSync(profileDir, { recursive: true })
    fs.writeFileSync(path.join(profileDir, 'worker-1.jsonl'), '{}')
    const summaryPath = path.join(
      distDir,
      'diagnostics',
      'static-generation-summary.json'
    )
    fs.writeFileSync(summaryPath, '{}')

    expect(prepareStaticGenerationProfile(distDir, false)).toEqual({
      enabled: false,
    })
    expect(fs.existsSync(profileDir)).toBe(false)
    expect(fs.existsSync(summaryPath)).toBe(false)
  })

  it('disables profiling when stale artifacts cannot be removed', () => {
    const error = new Error('cleanup failed')
    jest.spyOn(fs, 'rmSync').mockImplementation(() => {
      throw error
    })

    expect(prepareStaticGenerationProfile(distDir, true)).toEqual({
      enabled: false,
      error,
    })
  })

  it('does not remove through a symlinked diagnostics directory', () => {
    if (process.platform === 'win32') return

    const target = path.join(distDir, 'target')
    const targetProfileDir = path.join(target, 'static-generation')
    fs.mkdirSync(targetProfileDir, { recursive: true })
    fs.writeFileSync(path.join(targetProfileDir, 'worker-1.jsonl'), '{}')
    fs.writeFileSync(path.join(target, 'static-generation-summary.json'), '{}')
    fs.symlinkSync(target, path.join(distDir, 'diagnostics'))

    expect(prepareStaticGenerationProfile(distDir, false)).toMatchObject({
      enabled: false,
      error: expect.any(Error),
    })
    expect(
      fs.readFileSync(path.join(targetProfileDir, 'worker-1.jsonl'), 'utf8')
    ).toBe('{}')
    expect(
      fs.readFileSync(
        path.join(target, 'static-generation-summary.json'),
        'utf8'
      )
    ).toBe('{}')
  })

  it('writes an owner-only summary file', () => {
    if (process.platform === 'win32') return
    const profileDir = getStaticGenerationProfileDir(distDir)
    fs.mkdirSync(profileDir, { recursive: true })
    fs.writeFileSync(
      path.join(profileDir, 'worker-1.jsonl'),
      JSON.stringify({
        type: 'page',
        workerId: 'worker-1',
        phase: 'initial',
        page: '/p',
        start: 0,
        end: 1,
        ok: true,
        inFlightAtStart: 0,
      }) + '\n'
    )

    expect(writeStaticGenerationSummary(distDir)).not.toBeNull()
    const summaryPath = path.join(
      distDir,
      'diagnostics',
      'static-generation-summary.json'
    )
    expect(fs.statSync(summaryPath).mode & 0o777).toBe(0o600)
  })

  it('does not write a summary through a symlinked diagnostics directory', () => {
    if (process.platform === 'win32') return
    const target = path.join(distDir, 'target')
    const targetProfileDir = path.join(target, 'static-generation')
    fs.mkdirSync(targetProfileDir, { recursive: true })
    fs.writeFileSync(
      path.join(targetProfileDir, 'worker-1.jsonl'),
      JSON.stringify({
        type: 'page',
        workerId: 'worker-1',
        phase: 'initial',
        page: '/p',
        start: 0,
        end: 1,
        ok: true,
        inFlightAtStart: 0,
      }) + '\n'
    )
    fs.writeFileSync(path.join(target, 'static-generation-summary.json'), '{}')
    fs.symlinkSync(target, path.join(distDir, 'diagnostics'))

    expect(() => writeStaticGenerationSummary(distDir)).toThrow(
      'Refusing to use non-directory path for diagnostics'
    )
    expect(
      fs.readFileSync(
        path.join(target, 'static-generation-summary.json'),
        'utf8'
      )
    ).toBe('{}')
  })
})
