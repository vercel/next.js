import type { FlightRouterState } from '../../../shared/lib/app-router-types'
import type { AppHistoryState } from './router-reducer-types'
import { normalizeAppHistoryState } from './normalize-app-history-state'

describe('normalizeAppHistoryState', () => {
  it('returns undefined for a missing history state', () => {
    expect(normalizeAppHistoryState(undefined)).toBeUndefined()
    expect(normalizeAppHistoryState(null)).toBeUndefined()
  })

  it('returns an array-form history state unchanged', () => {
    const tree: FlightRouterState = [
      '',
      [
        [
          'children',
          [
            'dashboard',
            [
              ['children', ['__PAGE__', [], null, null, 0, '?a=1']],
              ['@modal', ['__DEFAULT__', []]],
            ],
          ],
        ],
        ['@sidebar', ['__DEFAULT__', []]],
      ],
      ['/dashboard', '?a=1'],
      'refetch',
      0b10000,
    ]
    const state: AppHistoryState = { tree, renderedSearch: '?a=1' }
    // Any read of a nested level throws, so this proves the normalizer does
    // not walk a tree that is already in the current form.
    const nestedParallelRoutes = new Proxy([] as FlightRouterState[1], {
      get() {
        throw new Error('Current-format history trees should not be walked')
      },
    })
    tree[1][0][1][1] = nestedParallelRoutes

    expect(normalizeAppHistoryState(state)).toBe(state)
    expect(normalizeAppHistoryState(state)?.tree).toBe(tree)
  })

  it('converts a legacy object-form tree with nested and named slots', () => {
    // The shape an older build stored in `history.state`. Named slots come
    // before `children` in the object to verify `children` is moved to index
    // 0 while the other keys keep their relative object order.
    const legacyTree = [
      '',
      {
        '@sidebar': ['__DEFAULT__', {}],
        '10': ['__DEFAULT__', {}],
        children: [
          'dashboard',
          {
            '@modal': [
              '(.)photo',
              { children: ['__PAGE__', {}, null, null, null, ''] },
            ],
            children: ['__PAGE__', {}, null, null, 0, '?a=1'],
            '@analytics': ['__DEFAULT__', {}],
          },
          null,
          null,
          0b10000,
        ],
        '@team': ['__DEFAULT__', {}],
        '2': ['__DEFAULT__', {}],
      },
      ['/dashboard', '?a=1'],
      'refetch',
    ]
    const state = { tree: legacyTree, renderedSearch: '?a=1' }

    const expected: FlightRouterState = [
      '',
      [
        [
          'children',
          [
            'dashboard',
            [
              ['children', ['__PAGE__', [], null, null, 0, '?a=1']],
              [
                '@modal',
                [
                  '(.)photo',
                  [['children', ['__PAGE__', [], null, null, null, '']]],
                ],
              ],
              ['@analytics', ['__DEFAULT__', []]],
            ],
            null,
            null,
            0b10000,
          ],
        ],
        ['2', ['__DEFAULT__', []]],
        ['10', ['__DEFAULT__', []]],
        ['@sidebar', ['__DEFAULT__', []]],
        ['@team', ['__DEFAULT__', []]],
      ],
      ['/dashboard', '?a=1'],
      'refetch',
    ]

    expect(normalizeAppHistoryState(state)).toEqual({
      tree: expected,
      renderedSearch: '?a=1',
    })
  })

  it('converts a legacy level without `children` keeping the slot order', () => {
    const legacyTree = [
      '',
      {
        '@b': ['__PAGE__', {}],
        '@a': ['__PAGE__', {}],
      },
    ]
    expect(
      normalizeAppHistoryState({ tree: legacyTree, renderedSearch: '' })
    ).toEqual({
      tree: [
        '',
        [
          ['@b', ['__PAGE__', []]],
          ['@a', ['__PAGE__', []]],
        ],
      ],
      renderedSearch: '',
    })
  })

  it('keeps other history state fields', () => {
    const result = normalizeAppHistoryState({
      tree: ['', { children: ['__PAGE__', {}] }],
      renderedSearch: '?q',
    })
    expect(result).toEqual({
      tree: ['', [['children', ['__PAGE__', []]]]],
      renderedSearch: '?q',
    })
  })
})
