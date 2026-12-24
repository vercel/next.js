import {
  encodePlainFlightRow,
  tryClonePlainCacheValue,
  tryDecodePlainFlightBuffer,
  type DirectCacheScope,
} from './plain-cache-value'
import {
  createDefaultCacheHandler,
  DEFAULT_CACHE_GET_EXPIRATION_SYNC,
  DEFAULT_CACHE_GET_SYNC,
  DEFAULT_CACHE_NOOP_REFRESH_TAGS,
  DEFAULT_CACHE_PENDING_SET,
  DEFAULT_CACHE_SET_BUFFER,
} from '../lib/cache-handlers/default'
import { streamFromBuffer } from '../stream-utils/node-web-streams-helper'

// Load vendored React Flight client directly to assert exact wire parity
// with `createFromReadableStream`.
const { createFromReadableStream } =
  // eslint-disable-next-line @next/internal/typechecked-require -- vendored production CJS bundle has no .d.ts
  require('next/dist/compiled/react-server-dom-webpack/cjs/react-server-dom-webpack-client.node.production.js') as {
    createFromReadableStream: (
      stream: ReadableStream<Uint8Array>,
      options?: unknown
    ) => Promise<unknown>
  }

const emptyServerConsumerManifest = {
  moduleMap: {},
  serverModuleMap: {},
  moduleLoading: null,
}

async function decodeWithFlightClient(rawBuffer: Buffer): Promise<unknown> {
  return createFromReadableStream(streamFromBuffer(rawBuffer), {
    serverConsumerManifest: emptyServerConsumerManifest,
  })
}

describe('plain-cache-value', () => {
  describe('tryClonePlainCacheValue & Flight wire parity', () => {
    const cases: Array<[string, unknown, unknown]> = [
      ['null', null, null],
      ['undefined', undefined, undefined],
      ['booleans', [true, false], [true, false]],
      ['numbers', [0, 42, -3.14, 1e10], [0, 42, -3.14, 1e10]],
      [
        'plain strings and unicode',
        ['hello', 'quote"\\n\t\x00', 'emoji 🚀 café'],
        ['hello', 'quote"\\n\t\x00', 'emoji 🚀 café'],
      ],
      [
        'dollar-prefixed strings and literal $undefined',
        ['$foo', '$$bar', '$undefined', '$$undefined', '$', 'a$b'],
        ['$foo', '$$bar', '$undefined', '$$undefined', '$', 'a$b'],
      ],
      [
        'undefined object props omitted & array slots kept',
        {
          a: 1,
          b: undefined,
          arr: [1, undefined, 'x'],
          nested: { u: undefined, v: 'ok' },
        },
        { a: 1, arr: [1, undefined, 'x'], nested: { v: 'ok' } },
      ],
      [
        'sparse array holes preserved as undefined',
        // eslint-disable-next-line no-sparse-arrays
        [1, , 3],
        [1, undefined, 3],
      ],
      [
        '100-flag batch payload',
        Object.fromEntries(
          Array.from({ length: 100 }, (_, i) => [
            `flag-${i}`,
            {
              value: i % 2 === 0,
              reason: 'rule_match',
              outcomeType: 'value',
              errorMessage: undefined,
              metrics: { ruleId: `rule-${i}`, variantId: `v-${i % 3}` },
            },
          ])
        ),
        Object.fromEntries(
          Array.from({ length: 100 }, (_, i) => [
            `flag-${i}`,
            {
              value: i % 2 === 0,
              reason: 'rule_match',
              outcomeType: 'value',
              metrics: { ruleId: `rule-${i}`, variantId: `v-${i % 3}` },
            },
          ])
        ),
      ],
    ]

    test.each(cases)(
      '%s matches React Flight createFromReadableStream parity',
      async (_name, input, expected) => {
        const cloned = tryClonePlainCacheValue(input)
        expect(cloned).not.toBeNull()
        expect(cloned!.value).toEqual(expected)

        // Encoded Flight row (`0:<json>\n`) decodes identically through real
        // React Flight client (`createFromReadableStream`)
        const rowStr = encodePlainFlightRow(
          cloned!.value,
          cloned!.needsFlightEscape
        )
        const rowBuf = Buffer.from(rowStr, 'utf8')
        const decodedByFlight = await decodeWithFlightClient(rowBuf)
        expect(decodedByFlight).toEqual(expected)

        // tryDecodePlainFlightBuffer decodes both direct `0:<json>\n` and
        // promise-wrapped `0:"$@1"\n1:<json>\n` buffers identically
        const decodedOurRow = tryDecodePlainFlightBuffer(rowBuf)
        expect(decodedOurRow).not.toBeNull()
        expect(decodedOurRow!.value).toEqual(expected)

        const promiseWrappedBuf = Buffer.from(
          `0:"$@1"\n1:${rowStr.slice(2)}`,
          'utf8'
        )
        const decodedPromiseWrappedByFlight =
          await decodeWithFlightClient(promiseWrappedBuf)
        const decodedPromiseWrapped =
          tryDecodePlainFlightBuffer(promiseWrappedBuf)
        expect(decodedPromiseWrapped).not.toBeNull()
        expect(decodedPromiseWrapped!.value).toEqual(
          decodedPromiseWrappedByFlight
        )
      }
    )

    it('produces a mutation-isolated deep clone', () => {
      const original = { nested: { count: 1 }, list: [{ ok: true }] }
      const cloned = tryClonePlainCacheValue(original)
      expect(cloned).not.toBeNull()
      const value = cloned!.value as typeof original
      value.nested.count = 99
      value.list[0].ok = false
      expect(original.nested.count).toBe(1)
      expect(original.list[0].ok).toBe(true)
    })

    it('ignores non-enumerable ordinary data properties like Flight does', async () => {
      const obj = { visible: 1 }
      Object.defineProperty(obj, 'hidden', {
        value: 2,
        enumerable: false,
      })
      const cloned = tryClonePlainCacheValue(obj)
      expect(cloned).not.toBeNull()
      expect(cloned!.value).toEqual({ visible: 1 })
      expect('hidden' in (cloned!.value as object)).toBe(false)
    })

    it('bails out when returning an excluded argument object ($T identity)', () => {
      const argObj = { id: 1 }
      const setExcluded = new Set<object>([argObj])
      expect(
        tryClonePlainCacheValue({ wrapped: argObj }, setExcluded)
      ).toBeNull()

      const wmExcluded = new WeakMap<object, string>([[argObj, '0:1:0']])
      expect(tryClonePlainCacheValue([argObj], wmExcluded)).toBeNull()
    })

    it('bails out without invoking object or array getters', () => {
      let getterCalled = 0
      const objWithGetter = {}
      Object.defineProperty(objWithGetter, 'x', {
        enumerable: true,
        get() {
          getterCalled++
          return 1
        },
      })
      expect(tryClonePlainCacheValue({ a: 1, bad: objWithGetter })).toBeNull()
      expect(getterCalled).toBe(0)

      const arrWithGetter: unknown[] = [1]
      Object.defineProperty(arrWithGetter, 1, {
        enumerable: true,
        get() {
          getterCalled++
          return 2
        },
      })
      expect(tryClonePlainCacheValue(arrWithGetter)).toBeNull()
      expect(getterCalled).toBe(0)
    })

    const bailoutCases: Array<[string, () => unknown]> = [
      ['Date', () => new Date()],
      ['Map', () => new Map([['a', 1]])],
      ['Set', () => new Set([1])],
      ['RegExp', () => /abc/],
      ['Uint8Array', () => new Uint8Array([1, 2, 3])],
      ['Promise', () => Promise.resolve(1)],
      ['thenable object', () => ({ then: () => {} })],
      [
        'non-enumerable thenable',
        () =>
          Object.defineProperty({}, 'then', {
            value: () => {},
            enumerable: false,
          }),
      ],
      ['toJSON hook', () => ({ toJSON: () => 'x' })],
      [
        'non-enumerable toJSON',
        () =>
          Object.defineProperty({}, 'toJSON', {
            value: () => 'x',
            enumerable: false,
          }),
      ],
      [
        'React element $$typeof',
        () => ({ $$typeof: Symbol.for('react.transitional.element') }),
      ],
      [
        'Object.create(null)',
        () => Object.assign(Object.create(null), { a: 1 }),
      ],
      [
        'class instance',
        () =>
          new (class Foo {
            a = 1
          })(),
      ],
      ['Proxy object', () => new Proxy({ a: 1 }, {})],
      ['Proxy array', () => new Proxy([1, 2], {})],
      [
        'shared reference (DAG)',
        () => {
          const shared = { a: 1 }
          return [shared, shared]
        },
      ],
      [
        'cyclic object',
        () => {
          const a: Record<string, unknown> = {}
          a.self = a
          return a
        },
      ],
      ['NaN', () => NaN],
      ['Infinity', () => Infinity],
      ['-Infinity', () => -Infinity],
      ['negative zero (-0)', () => -0],
      ['BigInt', () => BigInt(42)],
      ['Function', () => () => {}],
      ['Symbol', () => Symbol('s')],
      [
        'custom iterable',
        () => ({
          [Symbol.iterator]: function* () {
            yield 1
          },
        }),
      ],
      ['own __proto__', () => JSON.parse('{"__proto__":{"polluted":true}}')],
      [
        'deeply nested (>512)',
        () => {
          let cur: Record<string, unknown> = {}
          const root = cur
          for (let i = 0; i < 520; i++) {
            const next: Record<string, unknown> = {}
            cur.n = next
            cur = next
          }
          return root
        },
      ],
    ]

    test.each(bailoutCases)('bails out for %s', (_name, makeVal) => {
      expect(tryClonePlainCacheValue(makeVal())).toBeNull()
    })
  })

  describe('tryDecodePlainFlightBuffer bailouts', () => {
    it.each([
      ['multi-row stream', '0:{"a":"$1"}\n1:{"b":2}\n'],
      ['JSX element tuple', '0:["$","div",null,{"children":"hi"}]\n'],
      ['Flight $T temporary reference', '0:{"x":"$T0:1:0"}\n'],
      ['Flight $D Date reference', '0:"$D2026-01-01T00:00:00.000Z"\n'],
      ['Flight $NaN reference', '0:"$NaN"\n'],
      ['invalid JSON', '0:{not-json}\n'],
      ['missing trailing newline', '0:{"ok":true}'],
      ['unknown row prefix', '1:{"ok":true}\n'],
    ])('returns null for %s', (_name, payload) => {
      expect(
        tryDecodePlainFlightBuffer(Buffer.from(payload, 'utf8'))
      ).toBeNull()
    })
  })

  describe('DirectCacheScope React.cache, React.cacheSignal, and React hooks isolation', () => {
    it('returns false when no React async dispatcher is installed yet (cold Route Handler)', () => {
      jest.isolateModules(() => {
        jest.doMock('react', () => ({
          __SERVER_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE: {
            A: null,
            H: null,
          },
        }))
        const mod =
          require('./plain-cache-value') as typeof import('./plain-cache-value')
        expect(mod.ensureDirectCacheScopeDispatcher()).toBe(false)
      })
      jest.dontMock('react')
    })

    it('isolates React.cache per scope, aborts cacheSignal, and supports React.useId during sync render', async () => {
      const fallbackCache = new Map<Function, unknown>()
      const mockInternals: {
        A: {
          getCacheForType: (resourceType: () => unknown) => unknown
          cacheSignal: () => AbortSignal | null
        }
        H: Record<string, unknown> | null
      } = {
        A: {
          getCacheForType(resourceType: () => unknown) {
            let entry = fallbackCache.get(resourceType)
            if (entry === undefined) {
              entry = resourceType()
              fallbackCache.set(resourceType, entry)
            }
            return entry
          },
          cacheSignal() {
            return null
          },
        },
        H: null,
      }

      let mod!: typeof import('./plain-cache-value')
      jest.isolateModules(() => {
        jest.doMock('react', () => ({
          __SERVER_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE:
            mockInternals,
        }))
        mod =
          require('./plain-cache-value') as typeof import('./plain-cache-value')
      })
      jest.dontMock('react')

      expect(mod.ensureDirectCacheScopeDispatcher()).toBe(true)

      let callCount = 0
      const createMap = () => new Map<string, string>()
      const getCountFor = (k: string) => {
        const map = mockInternals.A.getCacheForType(createMap) as Map<
          string,
          string
        >
        let val = map.get(k)
        if (val === undefined) {
          callCount++
          val = `${k}:${callCount}`
          map.set(k, val)
        }
        return val
      }

      const scope1: DirectCacheScope = {
        cache: null,
        controller: null,
        handoffToFlight: false,
      }
      const scope2: DirectCacheScope = {
        cache: null,
        controller: null,
        handoffToFlight: false,
      }

      let signal1: AbortSignal | null = null
      let signal2: AbortSignal | null = null
      let id1: string | null = null

      const [res1, res2] = await Promise.all([
        mod.invokeInDirectCacheScope(
          scope1,
          async (k: unknown) => {
            // Synchronous hooks dispatcher (`internals.H`) is active before first await
            id1 = (mockInternals.H as { useId: () => string }).useId()
            const a = getCountFor(k as string)
            signal1 = mockInternals.A.cacheSignal()
            await Promise.resolve()
            const b = getCountFor(k as string)
            return [a, b]
          },
          ['same']
        ),
        mod.runInDirectCacheScope(scope2, async () => {
          const a = getCountFor('same')
          signal2 = mockInternals.A.cacheSignal()
          await Promise.resolve()
          const b = getCountFor('same')
          return [a, b]
        }),
      ])

      // Hooks dispatcher is restored after synchronous invocation
      expect(mockInternals.H).toBeNull()
      expect(id1).toBe('_S_1_')
      expect(scope1.usedId).toBe(true)

      // Deduplicated within each scope, isolated across scopes
      expect(res1[0]).toBe(res1[1])
      expect(res2[0]).toBe(res2[1])
      expect(res1[0]).not.toBe(res2[0])
      expect(callCount).toBe(2)

      expect(signal1).not.toBeNull()
      expect(signal2).not.toBeNull()
      expect(signal1).not.toBe(signal2)
      expect(signal1!.aborted).toBe(false)
      expect(signal2!.aborted).toBe(false)

      mod.abortDirectCacheScope(scope1)
      expect(signal1!.aborted).toBe(true)
      expect(signal2!.aborted).toBe(false)

      // When handed off to Flight, abortDirectCacheScope is a no-op
      scope2.handoffToFlight = true
      mod.abortDirectCacheScope(scope2)
      expect(signal2!.aborted).toBe(false)
    })
  })

  describe('DefaultCacheHandler non-enumerable fast-path hooks', () => {
    it('supports sync set/get/expiration, skips expire:0 in prod, and is not copied by object spread', async () => {
      const handler = createDefaultCacheHandler(1024 * 1024)
      expect(handler[DEFAULT_CACHE_NOOP_REFRESH_TAGS]).toBe(true)
      expect(typeof handler[DEFAULT_CACHE_GET_SYNC]).toBe('function')
      expect(typeof handler[DEFAULT_CACHE_SET_BUFFER]).toBe('function')
      expect(typeof handler[DEFAULT_CACHE_GET_EXPIRATION_SYNC]).toBe('function')

      // Spreading defaultCacheHandler into a custom wrapper must NOT inherit
      // internal fast-path symbols.
      const customWrapper = { ...handler }
      expect(customWrapper[DEFAULT_CACHE_GET_SYNC]).toBeUndefined()
      expect(customWrapper[DEFAULT_CACHE_SET_BUFFER]).toBeUndefined()
      expect(customWrapper[DEFAULT_CACHE_NOOP_REFRESH_TAGS]).toBeUndefined()
      expect(customWrapper[DEFAULT_CACHE_GET_EXPIRATION_SYNC]).toBeUndefined()

      const now = performance.timeOrigin + performance.now()
      const buf = Buffer.from('0:{"hello":"world"}\n', 'utf8')

      // expire: 0 is skipped in non-dev mode
      handler[DEFAULT_CACHE_SET_BUFFER]!(
        'dynamic-key',
        { timestamp: now, revalidate: 0, expire: 0, stale: 60, tags: [] },
        buf
      )
      expect(handler[DEFAULT_CACHE_GET_SYNC]!('dynamic-key')).toBeUndefined()

      // Persisted entry is readable synchronously
      handler[DEFAULT_CACHE_SET_BUFFER]!(
        'persisted-key',
        {
          timestamp: now,
          revalidate: 300,
          expire: 3600,
          stale: 60,
          tags: ['t1'],
        },
        buf
      )
      const hit = handler[DEFAULT_CACHE_GET_SYNC]!('persisted-key')
      expect(hit).toBeDefined()
      expect(hit).not.toBe(DEFAULT_CACHE_PENDING_SET)
      if (hit && hit !== DEFAULT_CACHE_PENDING_SET) {
        expect(hit.rawBuffer.equals(buf)).toBe(true)
      }

      // Pending async set signals DEFAULT_CACHE_PENDING_SET
      let resolveEntry!: (entry: any) => void
      const pendingEntry = new Promise<any>((r) => {
        resolveEntry = r
      })
      const setPromise = handler.set('pending-key', pendingEntry)
      expect(handler[DEFAULT_CACHE_GET_SYNC]!('pending-key')).toBe(
        DEFAULT_CACHE_PENDING_SET
      )
      resolveEntry({
        value: streamFromBuffer(buf),
        timestamp: now,
        revalidate: 300,
        expire: 3600,
        stale: 60,
        tags: [],
      })
      await setPromise

      // getExpirationSync matches async getExpiration
      await handler.updateTags(['sync-exp-tag'])
      const syncExp = handler[DEFAULT_CACHE_GET_EXPIRATION_SYNC]!([
        'sync-exp-tag',
      ])
      const asyncExp = await handler.getExpiration(['sync-exp-tag'])
      expect(syncExp).toBe(asyncExp)
      expect(syncExp).toBeGreaterThan(0)
    })
  })
})
