import { createSourceMapConsumer } from './source-map-consumer'

const MAP_URL = 'file:///proj/dist/chunk.js.map'

function basic(fields: Record<string, unknown>) {
  return { version: 3, names: [], ...fields }
}

describe('createSourceMapConsumer', () => {
  describe('index maps', () => {
    const indexMap = {
      version: 3,
      sections: [
        {
          offset: { line: 0, column: 0 },
          map: basic({ sources: ['a.js'], mappings: 'AAAA' }),
        },
        {
          offset: { line: 0, column: 10 },
          map: basic({ sources: ['b.js'], mappings: 'AAAA' }),
        },
        {
          offset: { line: 1, column: 0 },
          map: basic({ sources: ['c.js'], mappings: 'AAAA' }),
        },
      ],
    }

    it('maps a position exactly at a section offset into that section', () => {
      const consumer = createSourceMapConsumer(indexMap, MAP_URL)
      expect(consumer.originalPositionFor({ line: 1, column: 9 }).source).toBe(
        'file:///proj/dist/a.js'
      )
      expect(consumer.originalPositionFor({ line: 1, column: 10 }).source).toBe(
        'file:///proj/dist/b.js'
      )
      expect(consumer.originalPositionFor({ line: 2, column: 0 })).toEqual({
        source: 'file:///proj/dist/c.js',
        line: 1,
        column: 0,
        name: null,
      })
    })
  })

  describe('unmapped positions', () => {
    it('returns null for an unmapped prefix and for a line without segments', () => {
      const consumer = createSourceMapConsumer(
        basic({ sources: ['a.js'], mappings: 'KAAA;' }),
        MAP_URL
      )
      const unmapped = { source: null, line: null, column: null, name: null }
      expect(consumer.originalPositionFor({ line: 1, column: 0 })).toEqual(
        unmapped
      )
      expect(consumer.originalPositionFor({ line: 1, column: 5 }).source).toBe(
        'file:///proj/dist/a.js'
      )
      expect(consumer.originalPositionFor({ line: 2, column: 0 })).toEqual(
        unmapped
      )
    })

    it('returns a null source for a null entry in `sources`', () => {
      const consumer = createSourceMapConsumer(
        basic({ sources: [null], mappings: 'AAAA' }),
        MAP_URL
      )
      expect(consumer.originalPositionFor({ line: 1, column: 0 })).toEqual({
        source: null,
        line: null,
        column: null,
        name: null,
      })
    })

    it('returns a null source for an out-of-range source index', () => {
      // `AEAA`: generated column 0, source index +2 (only one source exists).
      const consumer = createSourceMapConsumer(
        basic({ sources: ['a.js'], mappings: 'AEAA' }),
        MAP_URL
      )
      expect(consumer.originalPositionFor({ line: 1, column: 0 }).source).toBe(
        null
      )
    })
  })

  describe('names', () => {
    it('returns the mapped name or null', () => {
      const consumer = createSourceMapConsumer(
        basic({ sources: ['a.js'], names: ['foo'], mappings: 'AAAAA,EAAE' }),
        MAP_URL
      )
      expect(consumer.originalPositionFor({ line: 1, column: 0 })).toEqual({
        source: 'file:///proj/dist/a.js',
        line: 1,
        column: 0,
        name: 'foo',
      })
      expect(consumer.originalPositionFor({ line: 1, column: 2 }).name).toBe(
        null
      )
    })
  })

  describe('sourceContentFor', () => {
    it('returns present content, and null for missing content or unknown sources', () => {
      const consumer = createSourceMapConsumer(
        basic({
          sources: ['a.js', 'b.js'],
          sourcesContent: ['A-CONTENT', null],
          mappings: 'AAAA,ECAA',
        }),
        MAP_URL
      )
      const a = consumer.originalPositionFor({ line: 1, column: 0 }).source!
      const b = consumer.originalPositionFor({ line: 1, column: 2 }).source!
      expect(consumer.sourceContentFor(a)).toBe('A-CONTENT')
      expect(consumer.sourceContentFor(b)).toBe(null)
      expect(consumer.sourceContentFor('file:///proj/dist/unknown.js')).toBe(
        null
      )
    })
  })

  describe('source resolution', () => {
    // Expected values are what `source-map@0.6.1` returns for the same inputs.
    it('resolves relative sources against the map URL and sourceRoot', () => {
      const withRoot = createSourceMapConsumer(
        basic({
          sourceRoot: 'src/',
          sources: ['../lib/a.ts'],
          mappings: 'AAAA',
        }),
        MAP_URL
      )
      expect(withRoot.originalPositionFor({ line: 1, column: 0 }).source).toBe(
        'file:///proj/dist/lib/a.ts'
      )

      const withoutRoot = createSourceMapConsumer(
        basic({
          sources: ['../lib/a.ts', 'webpack://app/b.ts', '/abs/c.ts'],
          mappings: 'AAAA,ECAA,ECAA',
        }),
        MAP_URL
      )
      expect(
        [0, 2, 4].map(
          (column) =>
            withoutRoot.originalPositionFor({ line: 1, column }).source
        )
      ).toEqual([
        'file:///proj/lib/a.ts',
        'webpack://app/b.ts',
        'file:///abs/c.ts',
      ])
    })

    it('normalizes relative sources like source-map without a map URL', () => {
      const consumer = createSourceMapConsumer(
        basic({
          sources: ['./a.js', 'webpack://app/./b.ts', '../c.js'],
          sourcesContent: ['A', 'B', 'C'],
          mappings: 'AAAA,ECAA,ECAA',
        })
      )
      const sources = [0, 2, 4].map(
        (column) => consumer.originalPositionFor({ line: 1, column }).source!
      )
      expect(sources).toEqual(['a.js', 'webpack://app/b.ts', '../c.js'])
      expect(
        sources.map((source) => consumer.sourceContentFor(source))
      ).toEqual(['A', 'B', 'C'])
      // The raw `sources` entry still finds the content.
      expect(consumer.sourceContentFor('./a.js')).toBe('A')

      const withRoot = createSourceMapConsumer(
        basic({
          sourceRoot: './src/',
          sources: ['../lib/a.js'],
          mappings: 'AAAA',
        })
      )
      expect(withRoot.originalPositionFor({ line: 1, column: 0 }).source).toBe(
        'lib/a.js'
      )
    })
  })

  describe('invalid source maps', () => {
    it('accepts the version as a string', () => {
      const consumer = createSourceMapConsumer(
        { version: '3', sources: ['a.js'], names: [], mappings: 'AAAA' },
        MAP_URL
      )
      expect(consumer.originalPositionFor({ line: 1, column: 0 }).source).toBe(
        'file:///proj/dist/a.js'
      )
    })

    it.each([
      [
        'an unsupported version',
        { version: 2, sources: [], names: [], mappings: '' },
      ],
      [
        'non-string mappings',
        { version: 3, sources: [], names: [], mappings: 5 },
      ],
      [
        'non-array sources',
        { version: 3, sources: 'a.js', names: [], mappings: '' },
      ],
      ['non-array sections', { version: 3, sections: 'x' }],
      [
        'a section without a numeric offset',
        {
          version: 3,
          sections: [
            {
              offset: { line: '0', column: 0 },
              map: basic({ sources: [], mappings: '' }),
            },
          ],
        },
      ],
      [
        'a section whose map is invalid',
        {
          version: 3,
          sections: [
            {
              offset: { line: 0, column: 0 },
              map: { version: 2, sources: [], names: [], mappings: '' },
            },
          ],
        },
      ],
      ['a non-object payload', 'not a map'],
      [
        'out-of-order sections',
        {
          version: 3,
          sections: [
            {
              offset: { line: 1, column: 0 },
              map: basic({ sources: [], mappings: '' }),
            },
            {
              offset: { line: 0, column: 5 },
              map: basic({ sources: [], mappings: '' }),
            },
          ],
        },
      ],
      [
        'a negative section offset',
        {
          version: 3,
          sections: [
            {
              offset: { line: -1, column: 0 },
              map: basic({ sources: [], mappings: '' }),
            },
          ],
        },
      ],
      [
        'a fractional section offset',
        {
          version: 3,
          sections: [
            {
              offset: { line: 0, column: 0.5 },
              map: basic({ sources: [], mappings: '' }),
            },
          ],
        },
      ],
      [
        'a non-string sourceRoot',
        basic({ sourceRoot: 123, sources: ['a.js'], mappings: 'AAAA' }),
      ],
      [
        'non-array names',
        basic({ sources: ['a.js'], names: 'x', mappings: 'AAAA' }),
      ],
      [
        'non-array sourcesContent',
        basic({ sources: ['a.js'], sourcesContent: 'x', mappings: 'AAAA' }),
      ],
    ])('throws at construction for %s', (_label, payload) => {
      expect(() => createSourceMapConsumer(payload, MAP_URL)).toThrow()
    })
  })
})
