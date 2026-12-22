import {
  decodePlainCacheKeyParts,
  tryEncodePlainCacheKeyParts,
} from './plain-cache-key'

// Load React's Flight client directly to assert byte-for-byte cache key parity
// with `encodeReply`.
const { encodeReply, createTemporaryReferenceSet } =
  (require('next/dist/compiled/react-server-dom-webpack/cjs/react-server-dom-webpack-client.node.production.js') as typeof import('next/dist/compiled/react-server-dom-webpack/cjs/react-server-dom-webpack-client.node.production.js'))

async function encodeWithReact(value: unknown): Promise<string | FormData> {
  return encodeReply(value, {
    temporaryReferences: createTemporaryReferenceSet(),
  })
}

describe('plain-cache-key', () => {
  describe('byte-for-byte parity with React encodeReply and round-trip decode', () => {
    const cases: Array<[string, readonly unknown[]]> = [
      ['empty args', ['id', [], ['build', '16.4.6']]],
      [
        'primitives and plain objects',
        [
          '80abc',
          [0, 'flag-1', false, true, null, 42, -3.14, { targetingKey: 'warm' }],
          ['build-id', '16.4.6'],
        ],
      ],
      [
        'undefined in objects and arrays',
        [
          'id',
          [
            { key: 'flag-0', defaultValue: false, options: undefined },
            [1, undefined, 'x'],
          ],
          ['b'],
        ],
      ],
      [
        'sparse array holes',
        // eslint-disable-next-line no-sparse-arrays
        ['id', [[1, , 3]], ['b']],
      ],
      [
        'dollar-prefixed strings and literal $undefined',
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
      ],
      [
        'symbol keys are ignored like JSON.stringify / encodeReply',
        ['id', [{ [Symbol('ignored')]: 1, kept: 'ok' }], ['b']],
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
      ],
    ]

    it.each(cases)('%s', async (_name, input) => {
      const fast = tryEncodePlainCacheKeyParts(input)
      expect(fast).not.toBeNull()

      const reactEncoded = await encodeWithReact(input)
      expect(typeof reactEncoded).toBe('string')
      expect(fast!.encoded).toBe(reactEncoded)

      const decoded = decodePlainCacheKeyParts<unknown[]>(fast!)
      expect(decoded).toEqual(
        // Sparse array holes decode as explicit `undefined` elements and symbol
        // keys are omitted, matching `encodeReply` / `decodeReply`.
        _name === 'sparse array holes'
          ? ['id', [[1, undefined, 3]], ['b']]
          : _name ===
              'symbol keys are ignored like JSON.stringify / encodeReply'
            ? ['id', [{ kept: 'ok' }], ['b']]
            : input
      )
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
      >(encoded!)
      expect(decoded1[1][0]).toEqual({
        targetingKey: 'warm',
        nested: { a: [1, 2] },
      })

      // Mutate first decoded copy and verify a second decode is unaffected
      decoded1[1][0].targetingKey = 'mutated-again'
      const decoded2 = decodePlainCacheKeyParts<
        [string, [typeof entity], string[]]
      >(encoded!)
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
      ['BigInt', ['id', [1n], ['b']]],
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
    ]

    it.each(bailoutCases)('returns null for %s', (_name, input) => {
      expect(tryEncodePlainCacheKeyParts(input)).toBeNull()
    })
  })
})
