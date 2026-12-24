import {
  cloneValidatedPlainArgsWithRefs,
  decodePlainCacheKeyParts,
  tryEncodePlainCacheKeyParts,
} from './plain-cache-key'

// Load React's Flight client directly to assert byte-for-byte cache key and
// temporary-reference parity with `encodeReply`.
const { encodeReply, createTemporaryReferenceSet } =
  // eslint-disable-next-line @next/internal/typechecked-require -- vendored production CJS bundle has no .d.ts
  require('next/dist/compiled/react-server-dom-webpack/cjs/react-server-dom-webpack-client.node.production.js') as {
    encodeReply: (
      value: unknown,
      options?: { temporaryReferences?: unknown }
    ) => Promise<string | FormData>
    createTemporaryReferenceSet: () => Map<string, unknown>
  }

describe('plain-cache-key', () => {
  describe('byte-for-byte parity with React encodeReply and round-trip decode', () => {
    const cases: Array<[string, readonly unknown[], readonly unknown[]]> = [
      [
        'empty args',
        ['id', [], ['build', '16.4.6']],
        ['id', [], ['build', '16.4.6']],
      ],
      [
        'primitives and plain objects',
        [
          '80abc',
          [0, 'flag-1', false, true, null, 42, -3.14, { targetingKey: 'warm' }],
          ['build-id', '16.4.6'],
        ],
        [
          '80abc',
          [0, 'flag-1', false, true, null, 42, -3.14, { targetingKey: 'warm' }],
          ['build-id', '16.4.6'],
        ],
      ],
      [
        'undefined in objects (deleted) and arrays (kept as undefined slot)',
        [
          'id',
          [
            { key: 'flag-0', defaultValue: false, options: undefined },
            [1, undefined, 'x'],
          ],
          ['b'],
        ],
        [
          'id',
          [{ key: 'flag-0', defaultValue: false }, [1, undefined, 'x']],
          ['b'],
        ],
      ],
      [
        'sparse array holes',
        // eslint-disable-next-line no-sparse-arrays
        ['id', [[1, , 3]], ['b']],
        ['id', [[1, undefined, 3]], ['b']],
      ],
      [
        'dollar-prefixed strings and literal $undefined',
        [
          'id',
          ['$foo', '$$bar', 'a$b', '$undefined', '$$undefined', '$', '$$'],
          ['b'],
        ],
        [
          'id',
          ['$foo', '$$bar', 'a$b', '$undefined', '$$undefined', '$', '$$'],
          ['b'],
        ],
      ],
      [
        'strings requiring JSON escaping and unicode',
        [
          'id',
          [
            'quote"here',
            'back\\slash',
            'line\nbreak\t\r\x00',
            'emoji 🚀 café',
            { 'k"1': 'v\\1', 'a:b': { nested: '$val' } },
          ],
          ['b'],
        ],
        [
          'id',
          [
            'quote"here',
            'back\\slash',
            'line\nbreak\t\r\x00',
            'emoji 🚀 café',
            { 'k"1': 'v\\1', 'a:b': { nested: '$val' } },
          ],
          ['b'],
        ],
      ],
      [
        'symbol keys are ignored like JSON.stringify / encodeReply',
        ['id', [{ [Symbol('ignored')]: 1, kept: 'ok' }], ['b']],
        ['id', [{ kept: 'ok' }], ['b']],
      ],
      [
        'batch of 100 flag descriptors with undefined options',
        [
          '80a1b2c3',
          [
            0,
            Array.from({ length: 100 }, (_, i) => ({
              key: `flag-${i}`,
              defaultValue: i % 2 === 1,
              options: undefined,
            })),
            { targetingKey: 'warm' },
          ],
          ['code-hash', '16.4.6'],
        ],
        [
          '80a1b2c3',
          [
            0,
            Array.from({ length: 100 }, (_, i) => ({
              key: `flag-${i}`,
              defaultValue: i % 2 === 1,
            })),
            { targetingKey: 'warm' },
          ],
          ['code-hash', '16.4.6'],
        ],
      ],
    ]

    it.each(cases)('%s', async (_name, input, expectedDecoded) => {
      const fastTempRefs = createTemporaryReferenceSet()
      const fast = tryEncodePlainCacheKeyParts(input, fastTempRefs)
      expect(fast).not.toBeNull()

      const reactTempRefs = createTemporaryReferenceSet()
      const reactEncoded = await encodeReply(input, {
        temporaryReferences: reactTempRefs,
      })
      expect(typeof reactEncoded).toBe('string')
      expect(fast!.encoded).toBe(reactEncoded)
      expect(Array.from(fastTempRefs.entries())).toStrictEqual(
        Array.from(reactTempRefs.entries())
      )

      const serverTempRefs = new WeakMap<object, string>()
      const decoded = decodePlainCacheKeyParts<unknown[]>(fast!, serverTempRefs)
      expect(decoded).toStrictEqual(expectedDecoded)
    })

    it('deletes undefined-valued own properties on objects while keeping array elements', () => {
      const input = [
        'id',
        [
          {
            options: undefined,
            key: 'flag',
            nested: { a: undefined, b: '$x' },
          },
          [1, undefined, 3],
        ],
        ['b'],
      ] as const
      const fast = tryEncodePlainCacheKeyParts(input)
      expect(fast).not.toBeNull()

      const decoded = decodePlainCacheKeyParts<
        [
          string,
          [
            {
              key: string
              options?: unknown
              nested: { a?: unknown; b: string }
            },
            unknown[],
          ],
          string[],
        ]
      >(fast!)!

      const obj = decoded[1][0]
      expect(Object.keys(obj)).toEqual(['key', 'nested'])
      expect(Object.hasOwn(obj, 'options')).toBe(false)
      expect(Object.keys(obj.nested)).toEqual(['b'])
      expect(Object.hasOwn(obj.nested, 'a')).toBe(false)
      expect(obj.nested.b).toBe('$x')

      const arr = decoded[1][1]
      expect(arr).toHaveLength(3)
      expect(1 in arr).toBe(true)
      expect(arr[1]).toBeUndefined()
    })

    it('populates server temporaryReferences matching decodeReply paths and skips colon keys', () => {
      const input = [
        'id',
        [{ params: { item: 'known' }, 'a:b': { skipped: true } }],
        ['b'],
      ] as const
      const fast = tryEncodePlainCacheKeyParts(input)
      expect(fast).not.toBeNull()

      const serverTempRefs = new WeakMap<object, string>()
      const decoded = decodePlainCacheKeyParts<
        [
          string,
          [{ params: { item: string }; 'a:b': { skipped: boolean } }],
          string[],
        ]
      >(fast!, serverTempRefs)!

      expect(serverTempRefs.get(decoded)).toBe('0')
      expect(serverTempRefs.get(decoded[1])).toBe('0:1')
      expect(serverTempRefs.get(decoded[1][0])).toBe('0:1:0')
      expect(serverTempRefs.get(decoded[1][0].params)).toBe('0:1:0:params')
      expect(serverTempRefs.get(decoded[1][0]['a:b'])).toBeUndefined()
      expect(serverTempRefs.get(decoded[2])).toBe('0:2')
    })

    it('clears client temporaryReferences when bailing out to encodeReply', () => {
      const tempRefs = createTemporaryReferenceSet()
      const fast = tryEncodePlainCacheKeyParts(
        ['id', [{ ok: true }, new Date(0)], ['b']],
        tempRefs
      )
      expect(fast).toBeNull()
      expect(tempRefs.size).toBe(0)
    })

    it('bails out without invoking object or array getters', async () => {
      let objectReads = 0
      const withObjectGetter = {
        get value() {
          return ++objectReads
        },
        date: new Date(0),
      }
      const tempRefs1 = createTemporaryReferenceSet()
      expect(
        tryEncodePlainCacheKeyParts(
          ['id', [withObjectGetter], ['b']],
          tempRefs1
        )
      ).toBeNull()
      expect(objectReads).toBe(0)
      expect(tempRefs1.size).toBe(0)

      // Subsequent fallback to encodeReply observes exactly one getter read.
      const encoded = await encodeReply(['id', [withObjectGetter], ['b']], {
        temporaryReferences: tempRefs1,
      })
      expect(typeof encoded).toBe('string')
      expect(objectReads).toBe(1)

      let arrayReads = 0
      const withArrayGetter: unknown[] = []
      Object.defineProperty(withArrayGetter, 0, {
        enumerable: true,
        get() {
          return ++arrayReads
        },
      })
      const tempRefs2 = createTemporaryReferenceSet()
      expect(
        tryEncodePlainCacheKeyParts(['id', [withArrayGetter], ['b']], tempRefs2)
      ).toBeNull()
      expect(arrayReads).toBe(0)
      expect(tempRefs2.size).toBe(0)
    })

    it('returns a fresh mutation-isolated clone on decode', () => {
      const entity = { targetingKey: 'warm', nested: { a: [1, 2] } }
      const input = ['id', [entity], ['b']] as const
      const encoded = tryEncodePlainCacheKeyParts(input)
      expect(encoded).not.toBeNull()

      // Mutate original after encoding
      entity.targetingKey = 'mutated'
      entity.nested.a.push(3)

      const decoded1 = decodePlainCacheKeyParts<
        [string, [typeof entity], string[]]
      >(encoded!)!
      expect(decoded1[1][0]).toEqual({
        targetingKey: 'warm',
        nested: { a: [1, 2] },
      })

      // Mutate first decoded copy and verify a second decode is unaffected
      decoded1[1][0].targetingKey = 'mutated-again'
      const decoded2 = decodePlainCacheKeyParts<
        [string, [typeof entity], string[]]
      >(encoded!)!
      expect(decoded2[1][0].targetingKey).toBe('warm')
    })

    it('tracks needsRevive accurately', () => {
      const plain = tryEncodePlainCacheKeyParts([
        'id',
        [1, 'hello', { a: true }],
        ['b'],
      ])
      expect(plain).not.toBeNull()
      expect(plain!.needsRevive).toBe(false)

      const withUndefined = tryEncodePlainCacheKeyParts([
        'id',
        [{ a: undefined }],
        ['b'],
      ])
      expect(withUndefined).not.toBeNull()
      expect(withUndefined!.needsRevive).toBe(true)

      const withDollar = tryEncodePlainCacheKeyParts(['id', ['$abc'], ['b']])
      expect(withDollar).not.toBeNull()
      expect(withDollar!.needsRevive).toBe(true)
    })
  })

  describe('bails out to encodeReply for non-plain values', () => {
    const shared = { x: 1 }
    const cyclic: Record<string, unknown> = {}
    cyclic.self = cyclic

    class CustomClass {
      x = 1
    }

    const bailoutCases: Array<[string, readonly unknown[]]> = [
      ['Date', ['id', [new Date(0)], ['b']]],
      ['Map', ['id', [new Map([['a', 1]])], ['b']]],
      ['Set', ['id', [new Set([1, 2])], ['b']]],
      ['RegExp', ['id', [/abc/], ['b']]],
      ['Uint8Array', ['id', [new Uint8Array([1, 2])], ['b']]],
      ['Promise', ['id', [Promise.resolve(1)], ['b']]],
      ['thenable object', ['id', [{ then: () => {} }], ['b']]],
      ['toJSON hook', ['id', [{ toJSON: () => 'custom' }], ['b']]],
      [
        'React element-like $$typeof',
        ['id', [{ $$typeof: Symbol.for('react.transitional.element') }], ['b']],
      ],
      ['Object.create(null)', ['id', [Object.create(null)], ['b']]],
      ['class instance', ['id', [new CustomClass()], ['b']]],
      ['Proxy object', ['id', [new Proxy({ a: 1 }, {})], ['b']]],
      ['Proxy array', ['id', [new Proxy([1, 2], {})], ['b']]],
      ['shared object reference (DAG)', ['id', [shared, shared], ['b']]],
      ['cyclic object', ['id', [cyclic], ['b']]],
      ['NaN', ['id', [Number.NaN], ['b']]],
      ['Infinity', ['id', [Number.POSITIVE_INFINITY], ['b']]],
      ['-Infinity', ['id', [Number.NEGATIVE_INFINITY], ['b']]],
      ['negative zero (-0)', ['id', [-0], ['b']]],
      ['BigInt', ['id', [BigInt(1)], ['b']]],
      ['Function', ['id', [() => {}], ['b']]],
      ['Symbol value', ['id', [Symbol('x')], ['b']]],
      [
        'custom iterable object',
        [
          'id',
          [
            {
              [Symbol.iterator]: function* () {
                yield 1
              },
            },
          ],
          ['b'],
        ],
      ],
      [
        '__proto__ own property',
        ['id', [JSON.parse('{"__proto__":{"a":1}}')], ['b']],
      ],
      [
        'non-enumerable thenable',
        [
          'id',
          [
            Object.defineProperty({}, 'then', {
              value: () => {},
              enumerable: false,
            }),
          ],
          ['b'],
        ],
      ],
      [
        'non-enumerable toJSON hook',
        [
          'id',
          [
            Object.defineProperty({}, 'toJSON', {
              value: () => 'x',
              enumerable: false,
            }),
          ],
          ['b'],
        ],
      ],
    ]

    it.each(bailoutCases)('returns null for %s', (_name, input) => {
      expect(tryEncodePlainCacheKeyParts(input)).toBeNull()
    })
  })

  describe('cloneValidatedPlainArgsWithRefs', () => {
    it('clones args with Flight undefined parity and collects all cloned object reference paths', () => {
      const firstArg = { a: 1, omitted: undefined, nested: { ok: true } }
      const secondArg = [1, undefined, 'x']
      const inputArgs: unknown[] = [firstArg, secondArg]
      const { args: cloned, objectRefs } =
        cloneValidatedPlainArgsWithRefs(inputArgs)

      expect(cloned).toEqual([
        { a: 1, nested: { ok: true } },
        [1, undefined, 'x'],
      ])
      expect('omitted' in (cloned[0] as object)).toBe(false)

      // Mutation isolation
      const clonedFirst = cloned[0] as { a: number; nested?: { ok: boolean } }
      const clonedNested = clonedFirst.nested!
      clonedNested.ok = false
      expect(firstArg.nested.ok).toBe(true)

      // Captures exact Flight paths up front, surviving subsequent property
      // deletion on the cloned args.
      delete clonedFirst.nested
      expect(objectRefs).toBeDefined()
      expect(objectRefs!.get(cloned)).toBe('0:1')
      expect(objectRefs!.get(clonedFirst)).toBe('0:1:0')
      expect(objectRefs!.get(clonedNested)).toBe('0:1:0:nested')
      expect(objectRefs!.get(cloned[1] as object)).toBe('0:1:1')
      expect(objectRefs!.has(inputArgs)).toBe(false)
      expect(objectRefs!.has(firstArg)).toBe(false)
    })
  })
})
