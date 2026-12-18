import { flightRouterStateSchema } from './types'
import { assert } from 'next/dist/compiled/superstruct'

const validFixtures = [
  [
    ['a', 'b', 'c', null],
    [
      ['a', [['a', 'b', 'c', null], []]],
      ['b', [['a', 'b', 'c', null], []]],
    ],
  ],
  [
    ['a', 'b', 'c', ['sibling1', 'sibling2']],
    [
      ['a', [['a', 'b', 'c', null], []]],
      ['b', [['a', 'b', 'c', []], []]],
    ],
    null,
    null,
    0b10000, // PrefetchHint.IsRootLayoutOrAbove
  ],
  [
    ['a', 'b', 'c', null],
    [
      ['a', [['a', 'b', 'c', null], []]],
      ['b', [['a', 'b', 'c', null], []]],
    ],
    null,
    'refetch',
  ],
  // leaf
  ['', []],
  // `children` at index 0, followed by named slots, nested
  [
    '',
    [
      [
        'children',
        [
          'dashboard',
          [
            ['children', ['__PAGE__', []]],
            ['@modal', ['(.)photo', [['children', ['__PAGE__', []]]]]],
          ],
        ],
      ],
      ['@sidebar', ['__DEFAULT__', []]],
    ],
  ],
  // a level with only named slots (no `children`)
  [
    '',
    [
      ['@a', ['__PAGE__', []]],
      ['@b', ['__PAGE__', []]],
    ],
  ],
]

const invalidFixtures = [
  // plain wrong
  ['1', 'b', 'c'],
  // invalid enum (missing 4th element)
  [['a', 'b', 'foo'], []],
  // invalid enum (with 4th element)
  [['a', 'b', 'foo', null], []],
  // invalid staticSiblings (not an array)
  [['a', 'b', 'c', 'not-an-array'], []],
  // invalid staticSiblings (array with non-strings)
  [['a', 'b', 'c', [1, 2]], []],
  // invalid url
  [
    ['a', 'b', 'c', null],
    [
      ['a', [['a', 'b', 'c', null], []]],
      ['b', [['a', 'b', 'c', null], []]],
    ],
    {
      invalid: 'invalid',
    },
  ],
  // invalid refresh marker (number instead of string)
  [
    ['a', 'b', 'c', null],
    [
      ['a', [['a', 'b', 'c', null], []]],
      ['b', [['a', 'b', 'c', null], []]],
    ],
    null,
    1,
  ],
  // legacy object form (top level)
  [
    '',
    {
      children: ['__PAGE__', {}],
    },
  ],
  // legacy object form (empty)
  ['', {}],
  // legacy object form nested inside the array form
  ['', [['children', ['dashboard', { children: ['__PAGE__', []] }]]]],
  // `children` not at index 0
  [
    '',
    [
      ['@sidebar', ['__DEFAULT__', []]],
      ['children', ['__PAGE__', []]],
    ],
  ],
  // `children` not at index 0 (nested)
  [
    '',
    [
      [
        'children',
        [
          'dashboard',
          [
            ['@modal', ['__DEFAULT__', []]],
            ['children', ['__PAGE__', []]],
          ],
        ],
      ],
    ],
  ],
  // duplicate slot keys
  [
    '',
    [
      ['children', ['__PAGE__', []]],
      ['@modal', ['__DEFAULT__', []]],
      ['@modal', ['__DEFAULT__', []]],
    ],
  ],
  // duplicate `children`
  [
    '',
    [
      ['children', ['__PAGE__', []]],
      ['children', ['__PAGE__', []]],
    ],
  ],
  // duplicate slot keys (nested)
  [
    '',
    [
      [
        'children',
        [
          'dashboard',
          [
            ['@a', ['__PAGE__', []]],
            ['@a', ['__PAGE__', []]],
          ],
        ],
      ],
    ],
  ],
  // malformed slot entry (missing subtree)
  ['', [['children']]],
  // malformed slot entry (non-string key)
  ['', [[1, ['__PAGE__', []]]]],
]

describe('flightRouterStateSchema', () => {
  it('should validate a correct flight router state', () => {
    for (const state of validFixtures) {
      expect(() => assert(state, flightRouterStateSchema)).not.toThrow()
    }
  })
  it.each(invalidFixtures.map((state) => [JSON.stringify(state), state]))(
    'should not validate an incorrect flight router state: %s',
    (_, state) => {
      expect(() => assert(state, flightRouterStateSchema)).toThrow()
    }
  )
})
