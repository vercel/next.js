import { prepareFlightRouterStateForRequest } from './flight-data-helpers'
import {
  PrefetchHint,
  type FlightRouterState,
} from '../shared/lib/app-router-types'

describe('prepareFlightRouterStateForRequest', () => {
  describe('HMR refresh handling', () => {
    it('should preserve complete state for HMR refresh requests', () => {
      const flightRouterState: FlightRouterState = [
        '__PAGE__',
        [],
        ['/some/url', ''],
        'refetch',
        PrefetchHint.IsRootLayoutOrAbove | 1,
        '?sensitive=data',
      ]

      const result = prepareFlightRouterStateForRequest(flightRouterState, true)
      const decoded = JSON.parse(decodeURIComponent(result))

      expect(decoded).toEqual(flightRouterState)
    })
  })

  describe('page search handling', () => {
    it('should strip the page search (index 5)', () => {
      const flightRouterState: FlightRouterState = [
        '__PAGE__',
        [],
        ['/some/url', ''],
        'refetch',
        PrefetchHint.IsRootLayoutOrAbove | 1,
        '?sensitive=data',
      ]

      const result = prepareFlightRouterStateForRequest(
        flightRouterState,
        false
      )
      const decoded = JSON.parse(decodeURIComponent(result))

      expect(decoded[5]).toBeUndefined()
    })
  })

  describe('__PAGE__ segment handling', () => {
    it('should preserve non-page segments', () => {
      const flightRouterState: FlightRouterState = ['regular-segment', []]

      const result = prepareFlightRouterStateForRequest(flightRouterState)
      const decoded = JSON.parse(decodeURIComponent(result))

      expect(decoded[0]).toBe('regular-segment')
    })

    it('should preserve dynamic segments', () => {
      const dynamicSegment: [string, string, 'd', null] = [
        'slug',
        'test-value',
        'd',
        null,
      ]
      const flightRouterState: FlightRouterState = [dynamicSegment, []]

      const result = prepareFlightRouterStateForRequest(flightRouterState)
      const decoded = JSON.parse(decodeURIComponent(result))

      expect(decoded[0]).toEqual(dynamicSegment)
    })
  })

  describe('URL stripping', () => {
    it('should always set URL (index 2) to null', () => {
      const flightRouterState: FlightRouterState = [
        'segment',
        [],
        ['/sensitive/url/path', ''],
      ]

      const result = prepareFlightRouterStateForRequest(flightRouterState)
      const decoded = JSON.parse(decodeURIComponent(result))

      expect(decoded[2]).toBeUndefined()
    })
  })

  describe('refresh marker handling', () => {
    it('should preserve "refetch" marker', () => {
      const flightRouterState: FlightRouterState = [
        'segment',
        [],
        ['/url', ''],
        'refetch',
      ]

      const result = prepareFlightRouterStateForRequest(flightRouterState)
      const decoded = JSON.parse(decodeURIComponent(result))

      expect(decoded[3]).toBe('refetch')
    })

    it('should preserve "inside-shared-layout" marker', () => {
      const flightRouterState: FlightRouterState = [
        'segment',
        [],
        ['/url', ''],
        'inside-shared-layout',
      ]

      const result = prepareFlightRouterStateForRequest(flightRouterState)
      const decoded = JSON.parse(decodeURIComponent(result))

      expect(decoded[3]).toBe('inside-shared-layout')
    })

    it('should strip "refresh" state (client-only)', () => {
      const flightRouterState: FlightRouterState = ['segment', [], ['/url', '']]

      const result = prepareFlightRouterStateForRequest(flightRouterState)
      const decoded = JSON.parse(decodeURIComponent(result))

      expect(decoded[2]).toBeUndefined()
    })

    it('should strip null refresh marker', () => {
      const flightRouterState: FlightRouterState = [
        'segment',
        [],
        ['/url', ''],
        null,
      ]

      const result = prepareFlightRouterStateForRequest(flightRouterState)
      const decoded = JSON.parse(decodeURIComponent(result))

      expect(decoded[3]).toBeUndefined()
    })
  })

  describe('optional fields preservation', () => {
    it('should preserve prefetchHints with IsRootLayoutOrAbove', () => {
      const flightRouterState: FlightRouterState = [
        'segment',
        [],
        null,
        null,
        PrefetchHint.IsRootLayoutOrAbove,
      ]

      const result = prepareFlightRouterStateForRequest(flightRouterState)
      const decoded = JSON.parse(decodeURIComponent(result))

      expect(decoded[4]).toBe(PrefetchHint.IsRootLayoutOrAbove)
    })

    it('should preserve prefetchHints with SegmentHasLoadingBoundary', () => {
      const flightRouterState: FlightRouterState = [
        'segment',
        [],
        null,
        null,
        PrefetchHint.SegmentHasLoadingBoundary,
      ]

      const result = prepareFlightRouterStateForRequest(flightRouterState)
      const decoded = JSON.parse(decodeURIComponent(result))

      expect(decoded[4]).toBe(PrefetchHint.SegmentHasLoadingBoundary)
    })

    it('should handle minimal FlightRouterState (only segment and parallelRoutes)', () => {
      const flightRouterState: FlightRouterState = ['segment', []]

      const result = prepareFlightRouterStateForRequest(flightRouterState)
      const decoded = JSON.parse(decodeURIComponent(result))

      expect(decoded).toEqual(['segment', []])
    })
  })

  describe('recursive processing of parallel routes', () => {
    it('should recursively process nested parallel routes', () => {
      const flightRouterState: FlightRouterState = [
        'parent',
        [
          ['children', ['__PAGE__', [], ['/nested/url', '']]],
          ['modal', ['modal-segment', [], ['/modal/url', ''], 'refetch']],
        ],
        ['/parent/url', ''],
        'inside-shared-layout',
      ]

      const result = prepareFlightRouterStateForRequest(flightRouterState)
      const decoded = JSON.parse(decodeURIComponent(result))

      expect(decoded).toEqual([
        'parent',
        [
          [
            'children',
            [
              '__PAGE__',
              [],
              // URL stripped
              // 'refresh' marker stripped
            ],
          ],
          [
            'modal',
            [
              'modal-segment',
              [],
              null, // URL stripped
              'refetch', // server marker preserved
            ],
          ],
        ],
        null, // URL stripped
        'inside-shared-layout', // server marker preserved
      ])
    })

    it('should handle deeply nested parallel routes', () => {
      const flightRouterState: FlightRouterState = [
        'root',
        [
          [
            'children',
            [
              'level1',
              [['children', ['__PAGE__', [], ['/deep/url', ''], 'refetch']]],
            ],
          ],
        ],
      ]

      const result = prepareFlightRouterStateForRequest(flightRouterState)
      const decoded = JSON.parse(decodeURIComponent(result))

      const [[childrenKey, level1]] = decoded[1]
      expect(childrenKey).toBe('children')
      const [[pageKey, page]] = level1[1]
      expect(pageKey).toBe('children')
      expect(page[0]).toBe('__PAGE__')
      expect(page[2]).toBeNull()
      expect(page[3]).toBe('refetch')
    })

    it('should preserve the order of parallel routes', () => {
      const flightRouterState: FlightRouterState = [
        '',
        [
          ['children', ['__PAGE__', []]],
          ['sidebar', ['__DEFAULT__', []]],
          ['modal', ['__DEFAULT__', []]],
        ],
      ]

      const result = prepareFlightRouterStateForRequest(flightRouterState)
      const decoded = JSON.parse(decodeURIComponent(result))

      expect(decoded[1].map(([key]: [string]) => key)).toEqual([
        'children',
        'sidebar',
        'modal',
      ])
    })
  })

  describe('real-world scenarios', () => {
    it('should handle complex FlightRouterState with all features', () => {
      const complexState: FlightRouterState = [
        '__PAGE__',
        [
          [
            'children',
            [
              'dashboard',
              [
                [
                  'modal',
                  [
                    '__PAGE__',
                    [],
                    ['/modal/path', ''],
                    null,
                    PrefetchHint.SegmentHasLoadingBoundary,
                  ],
                ],
              ],
              ['/dashboard/url', ''],
              'refetch',
              PrefetchHint.IsRootLayoutOrAbove |
                PrefetchHint.SegmentHasLoadingBoundary,
            ],
          ],
          [
            'sidebar',
            [['slug', 'user-123', 'd', null], [], ['/sidebar/url', ''], null],
          ],
        ],
        ['/main/url', ''],
        'inside-shared-layout',
        PrefetchHint.IsRootLayoutOrAbove |
          PrefetchHint.SegmentHasLoadingBoundary,
      ]

      const result = prepareFlightRouterStateForRequest(complexState)
      const decoded = JSON.parse(decodeURIComponent(result))

      // Root level checks
      expect(decoded[0]).toBe('__PAGE__')
      expect(decoded[2]).toBeNull() // URL stripped
      expect(decoded[3]).toBe('inside-shared-layout') // server marker preserved
      expect(decoded[4]).toBe(
        PrefetchHint.IsRootLayoutOrAbove |
          PrefetchHint.SegmentHasLoadingBoundary
      ) // prefetchHints preserved

      // Children route checks
      const [childrenKey, childrenRoute] = decoded[1][0]
      expect(childrenKey).toBe('children')
      expect(childrenRoute[2]).toBeNull() // URL stripped
      expect(childrenRoute[3]).toBe('refetch') // server marker preserved
      expect(childrenRoute[4]).toBe(
        PrefetchHint.IsRootLayoutOrAbove |
          PrefetchHint.SegmentHasLoadingBoundary
      ) // prefetchHints preserved

      // Modal route checks
      const [modalKey, modalRoute] = childrenRoute[1][0]
      expect(modalKey).toBe('modal')
      expect(modalRoute[0]).toBe('__PAGE__')
      expect(modalRoute[2]).toBeNull() // URL stripped
      expect(modalRoute[3]).toBeNull() // 'refresh' marker stripped
      expect(modalRoute[4]).toBe(PrefetchHint.SegmentHasLoadingBoundary) // prefetchHints preserved

      // Sidebar route (dynamic segment) checks
      const [sidebarKey, sidebarRoute] = decoded[1][1]
      expect(sidebarKey).toBe('sidebar')
      expect(sidebarRoute[0]).toEqual(['slug', 'user-123', 'd', null]) // dynamic segment preserved
      expect(sidebarRoute[2]).toBeUndefined() // URL stripped
      expect(sidebarRoute[3]).toBeUndefined() // null marker stripped
    })
  })
})
