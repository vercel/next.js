import {
  DEFAULT_SNAPSHOT_TTL_SECONDS,
  decodeTimingsSnapshot,
  encodeTimingsSnapshot,
  fetchOrCreateTimingsSnapshot,
} from '../lib/test-timings-snapshot'

const passThroughRetry = async <T>(op: () => Promise<T>) => op()

describe('test-timings-snapshot', () => {
  it('round-trips timings through gzipped base64 encoding', () => {
    const sample = {
      version: 2,
      variants: {
        'dev|turbopack': { 'test/e2e/a.test.ts': 12.5 },
      },
      legacy: { 'test/e2e/b.test.ts': 4 },
    }
    const encoded = encodeTimingsSnapshot(sample)
    expect(encoded.startsWith('gz:')).toBe(true)
    expect(decodeTimingsSnapshot(encoded)).toEqual(sample)
    expect(decodeTimingsSnapshot(JSON.stringify(sample))).toEqual(sample)
    expect(decodeTimingsSnapshot(sample)).toEqual(sample)
    expect(decodeTimingsSnapshot('gz:not-valid-gzip')).toBeNull()
    expect(decodeTimingsSnapshot(null)).toBeNull()
  })

  it('reuses an existing snapshot for the same key without fetching live KV', async () => {
    const frozen = {
      version: 2,
      variants: { 'start|turbopack': { 'test/a.test.ts': 10 } },
      legacy: {},
    }
    const store = new Map<string, string>([
      ['test-timings-snapshot:v2:sha1', encodeTimingsSnapshot(frozen)],
    ])
    const fetchLiveTimings = jest.fn()
    const set = jest.fn()

    const result = await fetchOrCreateTimingsSnapshot({
      client: {
        get: async (key) => store.get(key) ?? null,
        set,
      },
      retry: passThroughRetry,
      snapshotKey: 'test-timings-snapshot:v2:sha1',
      fetchLiveTimings,
    })

    expect(result).toEqual(frozen)
    expect(fetchLiveTimings).not.toHaveBeenCalled()
    expect(set).not.toHaveBeenCalled()
  })

  it('stores live timings with NX+EX on a miss and refreshes for a new key', async () => {
    const store = new Map<string, string>()
    const setCalls: Array<{ key: string; opts: { nx: true; ex: number } }> = []
    const client = {
      get: async (key: string) => store.get(key) ?? null,
      set: async (
        key: string,
        value: string,
        opts: { nx: true; ex: number }
      ) => {
        setCalls.push({ key, opts })
        if (store.has(key)) return null
        store.set(key, value)
        return 'OK'
      },
    }

    const run1Data = {
      version: 2,
      variants: { 'dev|turbopack': { 'test/a.test.ts': 10 } },
      legacy: {},
    }
    const run2Data = {
      version: 2,
      variants: {
        'dev|turbopack': { 'test/a.test.ts': 25, 'test/new.test.ts': 40 },
      },
      legacy: {},
    }

    const first = await fetchOrCreateTimingsSnapshot({
      client,
      retry: passThroughRetry,
      snapshotKey: 'test-timings-snapshot:v2:sha1',
      fetchLiveTimings: async () => run1Data,
    })
    const second = await fetchOrCreateTimingsSnapshot({
      client,
      retry: passThroughRetry,
      snapshotKey: 'test-timings-snapshot:v2:sha2',
      fetchLiveTimings: async () => run2Data,
    })

    expect(first).toEqual(run1Data)
    expect(second).toEqual(run2Data)
    expect(setCalls).toEqual([
      {
        key: 'test-timings-snapshot:v2:sha1',
        opts: { nx: true, ex: DEFAULT_SNAPSHOT_TTL_SECONDS },
      },
      {
        key: 'test-timings-snapshot:v2:sha2',
        opts: { nx: true, ex: DEFAULT_SNAPSHOT_TTL_SECONDS },
      },
    ])
  })

  it('returns the winning shard snapshot when SET NX loses a race', async () => {
    const winningData = {
      version: 2,
      variants: { 'start|turbopack': { 'test/a.test.ts': 11 } },
      legacy: {},
    }
    const losingData = {
      version: 2,
      variants: { 'start|turbopack': { 'test/a.test.ts': 99 } },
      legacy: {},
    }

    let getCount = 0
    const client = {
      get: async () => {
        getCount += 1
        return getCount === 1 ? null : encodeTimingsSnapshot(winningData)
      },
      set: async () => null,
    }

    const result = await fetchOrCreateTimingsSnapshot({
      client,
      retry: passThroughRetry,
      snapshotKey: 'test-timings-snapshot:v2:sha-race',
      fetchLiveTimings: async () => losingData,
    })

    expect(result).toEqual(winningData)
    expect(getCount).toBe(2)
  })

  it('falls back to live timings when the KV token is read-only', async () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {})
    const liveData = {
      version: 2,
      variants: { 'dev|turbopack': { 'test/a.test.ts': 7 } },
      legacy: {},
    }
    try {
      const result = await fetchOrCreateTimingsSnapshot({
        client: {
          get: async () => null,
          set: async () => {
            throw new Error('NOPERM this user has no permissions to run SET')
          },
        },
        retry: passThroughRetry,
        snapshotKey: 'test-timings-snapshot:v2:sha-ro',
        fetchLiveTimings: async () => liveData,
      })
      expect(result).toEqual(liveData)
      expect(warnSpy).toHaveBeenCalled()
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('returns null without writing when live timings fetch fails', async () => {
    const set = jest.fn()
    const result = await fetchOrCreateTimingsSnapshot({
      client: {
        get: async () => null,
        set,
      },
      retry: passThroughRetry,
      snapshotKey: 'test-timings-snapshot:v2:sha-empty',
      fetchLiveTimings: async () => null,
    })

    expect(result).toBeNull()
    expect(set).not.toHaveBeenCalled()
  })
})
