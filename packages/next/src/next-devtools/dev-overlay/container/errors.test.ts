import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createUnrenderedSegmentError } from '../../../shared/lib/instant-messages'
import {
  createShortLivedCacheError,
  createRuntimeBodyErrorInStaticRoute,
  createDynamicBodyErrorInStaticRoute,
  createNonPrerenderableBodyErrorInStaticRoute,
  createRuntimeMetadataErrorInStaticRoute,
  createDynamicMetadataErrorInStaticRoute,
  createNonPrerenderableMetadataErrorInStaticRoute,
  createRuntimeViewportErrorInStaticRoute,
  createDynamicViewportErrorInStaticRoute,
  createNonPrerenderableViewportErrorInStaticRoute,
  createDynamicBodyError,
  createDynamicBodyErrorInNavigation,
  createDynamicMetadataError,
  createDynamicOrRuntimeBodyError,
  createDynamicOrRuntimeMetadataError,
  createDynamicOrRuntimeViewportError,
  createDynamicViewportError,
  createRuntimeBodyError,
  createRuntimeBodyErrorInNavigation,
  createRuntimeMetadataError,
  createRuntimeViewportError,
  createLinkBodyErrorInNavigation,
  createLinkMetadataError,
  createLinkViewportError,
  createNavigationBodyErrorInNavigation,
  createPrefetchBodyErrorInNavigation,
  createNavigationMetadataError,
  createPrefetchMetadataError,
  createNavigationViewportError,
  createPrefetchViewportError,
} from '../../../server/app-render/blocking-route-messages'
import {
  createSyncIOClientError,
  createSyncIOError,
  createSyncIORuntimeError,
  type SyncIOApiType,
} from '../../../server/app-render/sync-io-messages'
import { ClientHookDynamicError } from '../../../server/dynamic-rendering-utils'
import {
  CACHE_STAGE_METADATA_EXPLANATION,
  EXPLANATIONS,
  CACHE_STAGE_VIEWPORT_EXPLANATION,
  SYNC_IO_CLIENT_DOCS,
  SYNC_IO_DOCS,
  getCards,
  getStaticRouteDocsUrl,
} from '../components/instant/instant-guidance-data'
import { InstantHeaderExplanation } from '../components/instant/instant-guidance'
import {
  deriveCauseFromCodeFrame,
  formatErrorHeadline,
  getBlockingRouteErrorDetails,
  getErrorTypeLabel,
  getLinkPrefetchPartialErrorDetails,
  getUnrenderedSegmentErrorDetails,
  isInstantNavigationError,
  getGuidanceVariant,
  isSyncIOClientError,
  isSyncIOError,
} from './errors'

const ROUTE = '/example'

describe('getErrorTypeLabel', () => {
  function getLabel(instance: Error) {
    const details = getBlockingRouteErrorDetails(instance)
    if (!details) {
      throw new Error('Expected Instant Insight details')
    }
    return getErrorTypeLabel(instance, 'runtime', details)
  }

  it('labels warning-only validation messages as Instant', () => {
    expect(getLabel(createNavigationMetadataError(ROUTE))).toBe('Instant')
    expect(getLabel(createPrefetchMetadataError(ROUTE))).toBe('Instant')
    expect(getLabel(createNavigationViewportError(ROUTE))).toBe('Instant')
    expect(getLabel(createPrefetchViewportError(ROUTE))).toBe('Instant')
    expect(getLabel(createLinkBodyErrorInNavigation(ROUTE))).toBe('Instant')
  })

  it('labels prerender failures as Blocking Route', () => {
    expect(getLabel(createRuntimeMetadataError(ROUTE))).toBe('Blocking Route')
    expect(getLabel(createRuntimeViewportError(ROUTE))).toBe('Blocking Route')
  })
})

describe('navigation stage Insight messages', () => {
  it.each([
    {
      error: () => createNavigationMetadataError(ROUTE),
      detail:
        "Metadata can already stream without blocking the route's UI, so delaying it until navigation may be unintentional.",
      fix: '[remove] Remove `navigation()` from `generateMetadata()`',
      secondFix:
        '[mark] Render a marker component that calls `await navigation()` inside `<Suspense>` on the page',
      docs: 'instant-navigation-stage-metadata',
      explanation:
        'Metadata can already stream, so delaying it may be unintentional.',
    },
    {
      error: () => createPrefetchMetadataError(ROUTE),
      detail:
        "Metadata can already stream without blocking the route's UI, so delaying it until a per-link prefetch or navigation may be unintentional.",
      fix: '[remove] Remove `prefetch()` from `generateMetadata()`',
      secondFix:
        '[mark] Render a marker component that calls `await prefetch()` inside `<Suspense>` on the page',
      docs: 'instant-navigation-stage-metadata',
      explanation:
        'Metadata can already stream, so delaying it may be unintentional.',
    },
    {
      error: () => createNavigationViewportError(ROUTE),
      detail:
        'This prevents Next.js from creating the App Shell, leading to a slower user experience.',
      fix: '[remove] Remove `navigation()` from `generateViewport()`',
      secondFix:
        '[ignore] Set `export const instant = false` to disable validation for this segment',
      docs: 'instant-navigation-stage-viewport',
      explanation:
        'This prevents Next.js from creating the App Shell, leading to a slower user experience.',
    },
    {
      error: () => createPrefetchViewportError(ROUTE),
      detail:
        'This prevents Next.js from creating the App Shell, leading to a slower user experience.',
      fix: '[remove] Remove `prefetch()` from `generateViewport()`',
      secondFix:
        '[ignore] Set `export const instant = false` to disable validation for this segment',
      docs: 'instant-navigation-stage-viewport',
      explanation:
        'This prevents Next.js from creating the App Shell, leading to a slower user experience.',
    },
  ])(
    'keeps the stage behavior and dedicated docs link',
    ({ error, detail, fix, secondFix, docs, explanation }) => {
      const instance = error()
      expect(instance.message).toContain(detail)
      expect(instance.message).toContain(fix)
      expect(instance.message).toContain(secondFix)
      expect(instance.message).toContain(
        `Learn more: https://nextjs.org/docs/messages/${docs}`
      )
      expect(getBlockingRouteErrorDetails(instance)).toMatchObject({
        explanation,
      })
    }
  )
})

describe('getGuidanceVariant', () => {
  describe('classifies runtime messages as runtime', () => {
    it.each([
      { description: 'body', error: () => createRuntimeBodyError(ROUTE) },
      {
        description: 'body in navigation',
        error: () => createRuntimeBodyErrorInNavigation(ROUTE),
      },
      {
        description: 'metadata',
        error: () => createRuntimeMetadataError(ROUTE),
      },
      {
        description: 'viewport',
        error: () => createRuntimeViewportError(ROUTE),
      },
    ])('$description', ({ error }) => {
      expect(getGuidanceVariant(error().message)).toBe('runtime')
    })
  })

  describe('classifies link messages as link', () => {
    it.each([
      {
        description: 'body',
        error: () => createLinkBodyErrorInNavigation(ROUTE),
      },
      {
        description: 'metadata',
        error: () => createLinkMetadataError(ROUTE),
      },
      {
        description: 'viewport',
        error: () => createLinkViewportError(ROUTE),
      },
    ])('$description', ({ error }) => {
      expect(getGuidanceVariant(error().message)).toBe('link')
    })
  })

  describe('classifies navigation messages as navigation', () => {
    it.each([
      {
        description: 'body',
        error: () => createNavigationBodyErrorInNavigation(ROUTE),
      },
      {
        description: 'metadata',
        error: () => createNavigationMetadataError(ROUTE),
      },
      {
        description: 'viewport',
        error: () => createNavigationViewportError(ROUTE),
      },
    ])('$description', ({ error }) => {
      expect(getGuidanceVariant(error().message)).toBe('navigation')
    })
  })

  describe('classifies prefetch messages as prefetch', () => {
    it.each([
      {
        description: 'body',
        error: () => createPrefetchBodyErrorInNavigation(ROUTE),
      },
      {
        description: 'metadata',
        error: () => createPrefetchMetadataError(ROUTE),
      },
      {
        description: 'viewport',
        error: () => createPrefetchViewportError(ROUTE),
      },
    ])('$description', ({ error }) => {
      expect(getGuidanceVariant(error().message)).toBe('prefetch')
    })
  })

  describe('classifies dynamic messages as dynamic', () => {
    it.each([
      { description: 'body', error: () => createDynamicBodyError(ROUTE) },
      {
        description: 'body in navigation',
        error: () => createDynamicBodyErrorInNavigation(ROUTE),
      },
      {
        description: 'metadata',
        error: () => createDynamicMetadataError(ROUTE),
      },
      {
        description: 'viewport',
        error: () => createDynamicViewportError(ROUTE),
      },
    ])('$description', ({ error }) => {
      expect(getGuidanceVariant(error().message)).toBe('dynamic')
    })
  })
})

describe('isSyncIOError', () => {
  it.each<[SyncIOApiType]>([['time'], ['random'], ['crypto']])(
    'returns true for createSyncIOError(%s)',
    (type) => {
      const message = createSyncIOError(ROUTE, 'expr', type).message
      expect(isSyncIOError(message)).toBe(true)
    }
  )

  it.each<[SyncIOApiType]>([['time'], ['random'], ['crypto']])(
    'returns true for createSyncIORuntimeError(%s)',
    (type) => {
      const message = createSyncIORuntimeError(ROUTE, 'expr', type).message
      expect(isSyncIOError(message)).toBe(true)
    }
  )

  it.each<[SyncIOApiType]>([['time'], ['random'], ['crypto']])(
    'returns true for createSyncIOClientError(%s)',
    (type) => {
      const message = createSyncIOClientError(ROUTE, 'expr', type).message
      expect(isSyncIOError(message)).toBe(true)
    }
  )

  it('returns false for non sync-IO factory output', () => {
    expect(isSyncIOError(createRuntimeBodyError(ROUTE).message)).toBe(false)
    expect(isSyncIOError(createDynamicMetadataError(ROUTE).message)).toBe(false)
  })

  it('returns false for an unrelated error message', () => {
    expect(isSyncIOError('Random unrelated error text')).toBe(false)
  })
})

describe('isSyncIOClientError', () => {
  it.each<[SyncIOApiType]>([['time'], ['random'], ['crypto']])(
    'returns true for createSyncIOClientError(%s)',
    (type) => {
      const message = createSyncIOClientError(ROUTE, 'expr', type).message
      expect(isSyncIOClientError(message)).toBe(true)
    }
  )

  it.each<[SyncIOApiType]>([['time'], ['random'], ['crypto']])(
    'returns false for createSyncIOError(%s)',
    (type) => {
      const message = createSyncIOError(ROUTE, 'expr', type).message
      expect(isSyncIOClientError(message)).toBe(false)
    }
  )

  it.each<[SyncIOApiType]>([['time'], ['random'], ['crypto']])(
    'returns false for createSyncIORuntimeError(%s)',
    (type) => {
      const message = createSyncIORuntimeError(ROUTE, 'expr', type).message
      expect(isSyncIOClientError(message)).toBe(false)
    }
  )
})

describe('getBlockingRouteErrorDetails', () => {
  it('classifies client hook errors separately', () => {
    expect(
      getBlockingRouteErrorDetails(
        new ClientHookDynamicError(ROUTE, 'useSearchParams()')
      )
    ).toEqual({
      type: 'client-hook',
      expression: 'useSearchParams()',
    })
  })

  it('classifies useParams() client hook errors', () => {
    expect(
      getBlockingRouteErrorDetails(
        new ClientHookDynamicError(ROUTE, 'useParams()')
      )
    ).toEqual({
      type: 'client-hook',
      expression: 'useParams()',
    })
  })

  it('classifies createRuntimeBodyError as blocking-route + runtime (SSR-only)', () => {
    expect(getBlockingRouteErrorDetails(createRuntimeBodyError(ROUTE))).toEqual(
      { type: 'blocking-route', variant: 'runtime', inNavigation: false }
    )
  })

  it('classifies createDynamicBodyError as blocking-route + dynamic (SSR-only)', () => {
    expect(getBlockingRouteErrorDetails(createDynamicBodyError(ROUTE))).toEqual(
      { type: 'blocking-route', variant: 'dynamic', inNavigation: false }
    )
  })

  it('classifies createRuntimeBodyErrorInNavigation as blocking-route + runtime + inNavigation', () => {
    expect(
      getBlockingRouteErrorDetails(createRuntimeBodyErrorInNavigation(ROUTE))
    ).toEqual({
      type: 'blocking-route',
      variant: 'runtime',
      inNavigation: true,
    })
  })

  it('classifies createDynamicBodyErrorInNavigation as blocking-route + dynamic + inNavigation', () => {
    expect(
      getBlockingRouteErrorDetails(createDynamicBodyErrorInNavigation(ROUTE))
    ).toEqual({
      type: 'blocking-route',
      variant: 'dynamic',
      inNavigation: true,
    })
  })

  it('classifies createLinkBodyErrorInNavigation as blocking-route + link + inNavigation', () => {
    expect(
      getBlockingRouteErrorDetails(createLinkBodyErrorInNavigation(ROUTE))
    ).toEqual({
      type: 'blocking-route',
      variant: 'link',
      inNavigation: true,
    })
  })

  it('classifies createNavigationBodyErrorInNavigation as blocking-route + navigation + inNavigation', () => {
    expect(
      getBlockingRouteErrorDetails(createNavigationBodyErrorInNavigation(ROUTE))
    ).toEqual({
      type: 'blocking-route',
      variant: 'navigation',
      inNavigation: true,
    })
  })

  it('classifies createPrefetchBodyErrorInNavigation as blocking-route + prefetch + inNavigation', () => {
    expect(
      getBlockingRouteErrorDetails(createPrefetchBodyErrorInNavigation(ROUTE))
    ).toEqual({
      type: 'blocking-route',
      variant: 'prefetch',
      inNavigation: true,
    })
  })

  it('classifies createDynamicOrRuntimeBodyError as blocking-route + dynamic (SSR-only)', () => {
    // The "either" factory has no clear runtime signal — falls into the
    // dynamic branch by `isRuntimeVariant`. Documents current behavior.
    expect(
      getBlockingRouteErrorDetails(createDynamicOrRuntimeBodyError(ROUTE))
    ).toEqual({
      type: 'blocking-route',
      variant: 'dynamic',
      inNavigation: false,
    })
  })

  it('classifies createRuntimeMetadataError as dynamic-metadata + runtime', () => {
    expect(
      getBlockingRouteErrorDetails(createRuntimeMetadataError(ROUTE))
    ).toEqual({ type: 'dynamic-metadata', variant: 'runtime' })
  })

  it('classifies createLinkMetadataError as dynamic-metadata + link', () => {
    expect(
      getBlockingRouteErrorDetails(createLinkMetadataError(ROUTE))
    ).toEqual({ type: 'dynamic-metadata', variant: 'link' })
  })

  it('classifies createNavigationMetadataError as dynamic-metadata + navigation', () => {
    expect(
      getBlockingRouteErrorDetails(createNavigationMetadataError(ROUTE))
    ).toEqual({
      type: 'dynamic-metadata',
      variant: 'navigation',
      explanation: CACHE_STAGE_METADATA_EXPLANATION,
    })
  })

  it('classifies createPrefetchMetadataError as dynamic-metadata + prefetch', () => {
    expect(
      getBlockingRouteErrorDetails(createPrefetchMetadataError(ROUTE))
    ).toEqual({
      type: 'dynamic-metadata',
      variant: 'prefetch',
      explanation: CACHE_STAGE_METADATA_EXPLANATION,
    })
  })

  it('classifies createDynamicMetadataError as dynamic-metadata + dynamic', () => {
    expect(
      getBlockingRouteErrorDetails(createDynamicMetadataError(ROUTE))
    ).toEqual({ type: 'dynamic-metadata', variant: 'dynamic' })
  })

  it('classifies createDynamicOrRuntimeMetadataError as dynamic-metadata + dynamic', () => {
    expect(
      getBlockingRouteErrorDetails(createDynamicOrRuntimeMetadataError(ROUTE))
    ).toEqual({ type: 'dynamic-metadata', variant: 'dynamic' })
  })

  it('classifies createRuntimeViewportError as dynamic-viewport + runtime', () => {
    expect(
      getBlockingRouteErrorDetails(createRuntimeViewportError(ROUTE))
    ).toEqual({ type: 'dynamic-viewport', variant: 'runtime' })
  })

  it('classifies createLinkViewportError as dynamic-viewport + link', () => {
    expect(
      getBlockingRouteErrorDetails(createLinkViewportError(ROUTE))
    ).toEqual({ type: 'dynamic-viewport', variant: 'link' })
  })

  it('classifies createNavigationViewportError as dynamic-viewport + navigation', () => {
    expect(
      getBlockingRouteErrorDetails(createNavigationViewportError(ROUTE))
    ).toEqual({
      type: 'dynamic-viewport',
      variant: 'navigation',
      explanation: CACHE_STAGE_VIEWPORT_EXPLANATION,
    })
  })

  it('classifies createPrefetchViewportError as dynamic-viewport + prefetch', () => {
    expect(
      getBlockingRouteErrorDetails(createPrefetchViewportError(ROUTE))
    ).toEqual({
      type: 'dynamic-viewport',
      variant: 'prefetch',
      explanation: CACHE_STAGE_VIEWPORT_EXPLANATION,
    })
  })

  it('classifies createDynamicViewportError as dynamic-viewport + dynamic', () => {
    expect(
      getBlockingRouteErrorDetails(createDynamicViewportError(ROUTE))
    ).toEqual({ type: 'dynamic-viewport', variant: 'dynamic' })
  })

  it('classifies createDynamicOrRuntimeViewportError as dynamic-viewport + dynamic', () => {
    expect(
      getBlockingRouteErrorDetails(createDynamicOrRuntimeViewportError(ROUTE))
    ).toEqual({ type: 'dynamic-viewport', variant: 'dynamic' })
  })

  it.each<[SyncIOApiType, string, string]>([
    ['time', 'Date.now()', 'Date.now()'],
    ['random', 'Math.random()', 'Math.random()'],
    ['crypto', 'crypto.randomUUID()', 'crypto.randomUUID()'],
  ])(
    'classifies createSyncIOError(%s) as sync-io + cause %s',
    (type, expression, expectedCause) => {
      expect(
        getBlockingRouteErrorDetails(createSyncIOError(ROUTE, expression, type))
      ).toEqual({
        type: 'sync-io',
        cause: expectedCause,
        thirdPartyPackage: null,
      })
    }
  )

  it.each<[SyncIOApiType, string, string]>([
    ['time', 'Date.now()', 'Date.now()'],
    ['random', 'Math.random()', 'Math.random()'],
    ['crypto', 'crypto.randomUUID()', 'crypto.randomUUID()'],
  ])(
    'classifies createSyncIOClientError(%s) as sync-io-client + cause %s',
    (type, expression, expectedCause) => {
      expect(
        getBlockingRouteErrorDetails(
          createSyncIOClientError(ROUTE, expression, type)
        )
      ).toEqual({
        type: 'sync-io-client',
        cause: expectedCause,
        thirdPartyPackage: null,
      })
    }
  )

  it.each<[string, Error, string]>([
    [
      'createSyncIOError',
      createSyncIOError(ROUTE, 'new Date()', 'time', 'external-time'),
      'sync-io',
    ],
    [
      'createSyncIORuntimeError',
      createSyncIORuntimeError(ROUTE, 'new Date()', 'time', 'external-time'),
      'sync-io',
    ],
    [
      'createSyncIOClientError',
      createSyncIOClientError(ROUTE, 'new Date()', 'time', 'external-time'),
      'sync-io-client',
    ],
  ])(
    'extracts the third-party package from %s',
    (_factory, error, expectedType) => {
      const explanation =
        expectedType === 'sync-io-client'
          ? 'This value would be evaluated during the prerender, instead of recomputed on each visit.'
          : 'This value can change between renders, so it must be either prerendered or computed later.'
      expect(error.message.split('\n\n')[1]).toBe(
        explanation + ' The call comes from the `external-time` package.'
      )
      expect(error.message).toMatch(
        /Learn more: \S+#when-the-read-comes-from-an-external-library$/
      )
      expect(isSyncIOError(error.message)).toBe(true)
      expect(isSyncIOClientError(error.message)).toBe(
        expectedType === 'sync-io-client'
      )
      const docsUrl = error.message.match(/Learn more: (\S+)$/)![1]
      const markup = renderToStaticMarkup(
        createElement(InstantHeaderExplanation, {
          explanation,
          docsUrl:
            expectedType === 'sync-io-client'
              ? SYNC_IO_CLIENT_DOCS['new Date()']
              : SYNC_IO_DOCS['new Date()'],
          thirdPartyPackage: 'external-time',
        })
      )
      expect(markup).toContain(
        explanation +
          ' The call comes from the <code>external-time</code> package.'
      )
      expect(markup).toContain(`href="${docsUrl}"`)
      expect(getBlockingRouteErrorDetails(error)).toEqual({
        type: expectedType,
        cause: 'new Date()',
        thirdPartyPackage: 'external-time',
      })
    }
  )

  it('extracts scoped third-party packages', () => {
    expect(
      getBlockingRouteErrorDetails(
        createSyncIOError(
          ROUTE,
          'crypto.getRandomValues()',
          'crypto',
          '@scope/pkg'
        )
      )
    ).toEqual({
      type: 'sync-io',
      cause: 'crypto.getRandomValues()',
      thirdPartyPackage: '@scope/pkg',
    })
  })

  // The time-type factory always appends `elapsedTimeBullet` text containing
  // `Date.now()` regardless of which API the user actually called. If
  // SYNC_IO_APIS is ordered wrong, `Date.now()` will match the bullet text
  // and shadow the real cause.
  it.each<[string, string]>([
    ['Date.now()', 'Date.now()'],
    ['new Date()', 'new Date()'],
    ['Date()', 'Date()'],
  ])(
    'preserves cause %s against the `Date.now()` mention in the time bullet',
    (expression, expectedCause) => {
      const error = createSyncIOError(ROUTE, expression, 'time')
      expect(getBlockingRouteErrorDetails(error)).toEqual({
        type: 'sync-io',
        cause: expectedCause,
        thirdPartyPackage: null,
      })
    }
  )

  it('returns null for an unrelated error', () => {
    expect(getBlockingRouteErrorDetails(new Error('regular bug'))).toBe(null)
  })
})

describe('client hook guidance', () => {
  it('shows Stream and Block cards for useSearchParams', () => {
    const cards = getCards('client-hook', 'runtime', 'useSearchParams()')
    expect(cards.map((card) => card.id)).toEqual([
      'wrap-in-or-move-into-suspense',
      'allow-blocking-route',
    ])
    expect(cards.map((card) => card.group)).toEqual(['stream', 'block'])
  })

  it('shows Stream and Block cards for useParams', () => {
    const cards = getCards('client-hook', 'runtime', 'useParams()')
    expect(cards.map((card) => card.id)).toEqual([
      'wrap-in-or-move-into-suspense',
      'allow-blocking-route',
    ])
    expect(cards.map((card) => card.group)).toEqual(['stream', 'block'])
  })

  it('shows Stream and Block cards for hooks (no GSP)', () => {
    const expected = ['wrap-in-or-move-into-suspense', 'allow-blocking-route']
    expect(
      getCards('client-hook', 'runtime', 'usePathname()').map((c) => c.id)
    ).toEqual(expected)
    expect(
      getCards('client-hook', 'runtime', 'useSelectedLayoutSegment()').map(
        (c) => c.id
      )
    ).toEqual(expected)
    expect(
      getCards('client-hook', 'runtime', 'useSelectedLayoutSegments()').map(
        (c) => c.id
      )
    ).toEqual(expected)
  })
})

describe('card sets for all error families', () => {
  it('blocking-route runtime', () => {
    expect(
      getCards('blocking-route', 'runtime').map((card) => card.id)
    ).toEqual(['wrap-in-or-move-into-suspense', 'allow-blocking-route'])
  })

  it('blocking-route dynamic', () => {
    expect(
      getCards('blocking-route', 'dynamic').map((card) => card.id)
    ).toEqual([
      'wrap-in-or-move-into-suspense',
      'cache-the-component-or-data',
      'allow-blocking-route',
    ])
  })

  it('blocking-route dynamic with connection() drops the cache card', () => {
    expect(
      getCards('blocking-route', 'dynamic', 'connection').map((card) => card.id)
    ).toEqual(['wrap-in-or-move-into-suspense', 'allow-blocking-route'])
  })

  it('metadata runtime', () => {
    expect(getCards('metadata', 'runtime').map((card) => card.id)).toEqual([
      'use-static-metadata',
      'mark-the-route-as-dynamic',
    ])
  })

  it.each(['prefetch', 'navigation'] as const)('metadata %s', (variant) => {
    const cards = getCards('metadata', variant)
    expect(cards.map((card) => card.id)).toEqual([
      'remove-the-api-call',
      'confirm-the-metadata-delay',
    ])
    expect(cards[0]).toMatchObject({
      title: 'Remove the API call',
      group: 'remove',
    })
    expect(cards[1]).toMatchObject({
      title: 'Confirm the metadata delay',
      group: 'mark',
    })
    expect(cards[0].snippets).toContainEqual({
      text: `-  await ${variant}()`,
      highlight: true,
    })
    expect(cards[1].snippets).toContainEqual({
      text: `await ${variant}()`,
      highlight: true,
    })
  })

  it('metadata dynamic', () => {
    expect(getCards('metadata', 'dynamic').map((card) => card.id)).toEqual([
      'cache-the-metadata',
      'mark-the-route-as-dynamic',
    ])
  })

  it('metadata dynamic with connection() drops the cache card', () => {
    expect(
      getCards('metadata', 'dynamic', 'connection').map((card) => card.id)
    ).toEqual(['mark-the-route-as-dynamic'])
  })

  it('viewport runtime', () => {
    expect(getCards('viewport', 'runtime').map((card) => card.id)).toEqual([
      'use-static-viewport',
      'allow-blocking-route',
    ])
  })

  it.each(['prefetch', 'navigation'] as const)('viewport %s', (variant) => {
    const cards = getCards('viewport', variant)
    expect(cards.map((card) => card.id)).toEqual([
      'remove-the-api-call',
      'disable-validation-on-this-route',
    ])
    expect(cards[0].snippets).toContainEqual({
      text: `-  await ${variant}()`,
      highlight: true,
    })
  })

  it('viewport dynamic', () => {
    expect(getCards('viewport', 'dynamic').map((card) => card.id)).toEqual([
      'cache-the-viewport-data',
      'allow-blocking-route',
    ])
  })

  it('viewport dynamic with connection() drops the cache card', () => {
    expect(
      getCards('viewport', 'dynamic', 'connection').map((card) => card.id)
    ).toEqual(['allow-blocking-route'])
  })

  it('unrendered-segment', () => {
    expect(
      getCards('unrendered-segment', 'runtime').map((card) => card.id)
    ).toEqual(['render-the-segment', 'skip-validation-on-the-segment'])
  })

  it('link-prefetch-partial', () => {
    expect(
      getCards('link-prefetch-partial', 'runtime').map((card) => card.id)
    ).toEqual([
      'opt-into-partial-prefetching',
      'use-the-default-prefetch',
      'disable-validation-on-this-route',
    ])
  })

  it.each<[SyncIOApiType, string]>([
    ['time', 'Date.now()'],
    ['random', 'Math.random()'],
    ['crypto', 'crypto.randomUUID()'],
  ])('distinguishes server and client sync IO fixes for %s', (type, cause) => {
    const serverCards = getCards('sync-io', 'runtime', cause)
    expect(serverCards[0].snippets).toContainEqual({
      text: 'await io()',
      highlight: true,
    })
    const clientExample = serverCards
      .find((card) => card.group === 'client')
      ?.snippets.map(({ text }) => text)
      .join('\n')
    expect(clientExample).toMatch(
      /<Suspense fallback=.*>\s+<\w+ \/>\s+<\/Suspense>/
    )

    for (const factory of [createSyncIOError, createSyncIORuntimeError]) {
      const message = factory(ROUTE, cause, type).message
      expect(message).toContain('`await io()` before this read')
      expect(message).toContain(
        'Client Component and wrap it in a parent `<Suspense>` boundary'
      )
    }

    const clientCards = getCards('sync-io-client', 'runtime', cause)
    expect(clientCards[0]).toMatchObject({
      id: 'wrap-in-or-move-into-suspense',
      group: 'stream',
    })
    const handler = clientCards
      .find((card) => card.group === 'defer')
      ?.snippets.map(({ text }) => text)
      .join('\n')
      .match(/onClick=\{\(\) => \{([^}]+)\}/)?.[1]
    expect(handler).toContain(cause)
    expect(createSyncIOClientError(ROUTE, cause, type).message).toContain(
      '[stream] Wrap the Client Component in `<Suspense fallback={...}>`'
    )
  })

  it('sync-io math', () => {
    expect(
      getCards('sync-io', 'runtime', 'Math.random()').map((card) => card.id)
    ).toEqual([
      'render-at-request-time',
      'cache-the-random-value',
      'render-on-the-client',
    ])
  })

  it('sync-io date', () => {
    expect(
      getCards('sync-io', 'runtime', 'Date.now()').map((card) => card.id)
    ).toEqual([
      'render-at-request-time',
      'cache-the-timestamp',
      'render-on-the-client',
      'measure-elapsed-time',
    ])
  })

  it('sync-io crypto', () => {
    expect(
      getCards('sync-io', 'runtime', 'crypto.randomUUID()').map(
        (card) => card.id
      )
    ).toEqual([
      'render-at-request-time',
      'cache-the-generated-value',
      'render-on-the-client',
    ])
  })

  it('sync-io-client math', () => {
    expect(
      getCards('sync-io-client', 'runtime', 'Math.random()').map(
        (card) => card.id
      )
    ).toEqual([
      'wrap-in-or-move-into-suspense',
      'move-into-effect-or-event-handler',
    ])
  })

  it('sync-io-client date', () => {
    expect(
      getCards('sync-io-client', 'runtime', 'Date.now()').map((card) => card.id)
    ).toEqual([
      'wrap-in-or-move-into-suspense',
      'move-into-effect-or-event-handler',
      'measure-elapsed-time',
    ])
  })

  it('sync-io-client crypto', () => {
    expect(
      getCards('sync-io-client', 'runtime', 'crypto.randomUUID()').map(
        (card) => card.id
      )
    ).toEqual([
      'wrap-in-or-move-into-suspense',
      'move-into-effect-or-event-handler',
    ])
  })
})

describe('getUnrenderedSegmentErrorDetails', () => {
  it('parses route and a single unrendered segment file', () => {
    const error = createUnrenderedSegmentError(ROUTE, ['app/example/page.tsx'])
    expect(getUnrenderedSegmentErrorDetails(error)).toEqual({
      type: 'unrendered-segment',
      route: ROUTE,
      files: ['app/example/page.tsx'],
    })
  })

  it('parses route and multiple unrendered segment files', () => {
    const error = createUnrenderedSegmentError(ROUTE, [
      'app/example/@sidebar/page.tsx',
      'app/example/page.tsx',
    ])
    expect(getUnrenderedSegmentErrorDetails(error)).toEqual({
      type: 'unrendered-segment',
      route: ROUTE,
      files: ['app/example/@sidebar/page.tsx', 'app/example/page.tsx'],
    })
  })

  it('parses route with no segment list (defensive — framework currently always emits one)', () => {
    const error = createUnrenderedSegmentError(ROUTE, [])
    expect(getUnrenderedSegmentErrorDetails(error)).toEqual({
      type: 'unrendered-segment',
      route: ROUTE,
      files: [],
    })
  })

  it('returns null when the headline substring is absent', () => {
    expect(getUnrenderedSegmentErrorDetails(new Error('regular bug'))).toBe(
      null
    )
  })

  it('returns null when the headline matches but the route prefix is missing', () => {
    expect(
      getUnrenderedSegmentErrorDetails(
        new Error(
          'Could not validate that a segment in your UI has instant navigation.'
        )
      )
    ).toBe(null)
  })
})

describe('getLinkPrefetchPartialErrorDetails', () => {
  function createLinkPrefetchPartialError(pathname: string): Error {
    return new Error(
      `Next.js encountered dynamic data during prefetching for "${pathname}".\n\n` +
        `This will lead to slower, more expensive prefetches.`
    )
  }

  it('parses the pathname', () => {
    expect(
      getLinkPrefetchPartialErrorDetails(
        createLinkPrefetchPartialError('/dashboard')
      )
    ).toEqual({
      type: 'link-prefetch-partial',
      pathname: '/dashboard',
    })
  })

  it('returns null for an unrelated error', () => {
    expect(getLinkPrefetchPartialErrorDetails(new Error('regular bug'))).toBe(
      null
    )
  })

  it('returns null when the headline matches but the prefix is wrong', () => {
    expect(
      getLinkPrefetchPartialErrorDetails(
        new Error(
          'Some preamble: Next.js encountered dynamic data during prefetching for "/x".'
        )
      )
    ).toBe(null)
  })
})

describe('isInstantNavigationError', () => {
  it('returns true for navigation-phase blocking-route errors', () => {
    expect(
      isInstantNavigationError(createRuntimeBodyErrorInNavigation(ROUTE))
    ).toBe(true)
    expect(
      isInstantNavigationError(createDynamicBodyErrorInNavigation(ROUTE))
    ).toBe(true)
    expect(
      isInstantNavigationError(createLinkBodyErrorInNavigation(ROUTE))
    ).toBe(true)
  })

  it('returns true for unrendered-segment errors', () => {
    expect(
      isInstantNavigationError(
        createUnrenderedSegmentError(ROUTE, ['app/example/page.tsx'])
      )
    ).toBe(true)
  })

  it('returns true for link-prefetch-partial warnings', () => {
    const error = new Error(
      `Next.js encountered dynamic data during prefetching for "/dashboard".`
    )
    expect(isInstantNavigationError(error)).toBe(true)
  })

  it('returns true for prefetch and navigation in metadata and viewport', () => {
    expect(isInstantNavigationError(createNavigationMetadataError(ROUTE))).toBe(
      true
    )
    expect(isInstantNavigationError(createPrefetchMetadataError(ROUTE))).toBe(
      true
    )
    expect(isInstantNavigationError(createNavigationViewportError(ROUTE))).toBe(
      true
    )
    expect(isInstantNavigationError(createPrefetchViewportError(ROUTE))).toBe(
      true
    )
  })

  it('returns false for prerender-phase blocking-route errors', () => {
    expect(isInstantNavigationError(createRuntimeBodyError(ROUTE))).toBe(false)
    expect(isInstantNavigationError(createDynamicBodyError(ROUTE))).toBe(false)
  })

  it('returns false for blocking metadata/viewport/sync-io errors', () => {
    expect(isInstantNavigationError(createDynamicMetadataError(ROUTE))).toBe(
      false
    )
    expect(isInstantNavigationError(createRuntimeViewportError(ROUTE))).toBe(
      false
    )
    expect(
      isInstantNavigationError(
        createSyncIOError(ROUTE, 'Math.random()', 'random')
      )
    ).toBe(false)
  })

  it('returns false for unrelated errors', () => {
    expect(isInstantNavigationError(new Error('regular bug'))).toBe(false)
  })
})

describe('deriveCauseFromCodeFrame', () => {
  const connectionFrame = `  3 | export default async function Page() {\n> 4 |   await connection();\n    |                   ^\n  5 |   return <p>OK</p>;`
  const fetchFrame = `  1 | export default async function Page() {\n> 2 |   const r = await fetch("/api");\n    |                     ^\n  3 |   return <p>{r.status}</p>;`

  it('returns "connection" when the highlighted line calls connection()', () => {
    expect(
      deriveCauseFromCodeFrame('blocking-route', 'dynamic', connectionFrame)
    ).toBe('connection')
    expect(
      deriveCauseFromCodeFrame('metadata', 'dynamic', connectionFrame)
    ).toBe('connection')
    expect(
      deriveCauseFromCodeFrame('viewport', 'dynamic', connectionFrame)
    ).toBe('connection')
  })

  it('returns undefined when the highlighted line is a fetch/db call', () => {
    expect(
      deriveCauseFromCodeFrame('blocking-route', 'dynamic', fetchFrame)
    ).toBeUndefined()
  })

  it('returns undefined for runtime variant even if connection() is in scope', () => {
    expect(
      deriveCauseFromCodeFrame('blocking-route', 'runtime', connectionFrame)
    ).toBeUndefined()
  })

  it('returns undefined for kinds that do not show a cache card', () => {
    expect(
      deriveCauseFromCodeFrame('client-hook', 'dynamic', connectionFrame)
    ).toBeUndefined()
    expect(
      deriveCauseFromCodeFrame('sync-io', 'dynamic', connectionFrame)
    ).toBeUndefined()
  })

  it('returns undefined when there is no code frame', () => {
    expect(
      deriveCauseFromCodeFrame('blocking-route', 'dynamic', null)
    ).toBeUndefined()
    expect(
      deriveCauseFromCodeFrame('blocking-route', 'dynamic', undefined)
    ).toBeUndefined()
  })

  it('does not match when connection() appears only in a non-highlighted line', () => {
    const frame = `  1 | import { connection } from "next/server";\n> 2 |   await fetch("/api");\n    |         ^`
    expect(
      deriveCauseFromCodeFrame('blocking-route', 'dynamic', frame)
    ).toBeUndefined()
  })
})

describe('fully static route errors', () => {
  const runtimeDataExplanation =
    'This route is configured to be fully static, but runtime data from `cookies()`, `headers()`, `params`, or `searchParams` requires rendering at request time.'
  const uncachedDataExplanation =
    'This route is configured to be fully static, but an uncached `fetch(...)`, database call, or `connection()` requires rendering at request time.'
  const combinedDataExplanation =
    'This route is configured to be fully static, but some data requires rendering at request time.'

  it.each([
    [createRuntimeBodyErrorInStaticRoute, runtimeDataExplanation],
    [createDynamicBodyErrorInStaticRoute, uncachedDataExplanation],
    [createNonPrerenderableBodyErrorInStaticRoute, combinedDataExplanation],
    [createRuntimeMetadataErrorInStaticRoute, runtimeDataExplanation],
    [createDynamicMetadataErrorInStaticRoute, uncachedDataExplanation],
    [createNonPrerenderableMetadataErrorInStaticRoute, combinedDataExplanation],
    [createRuntimeViewportErrorInStaticRoute, runtimeDataExplanation],
    [createDynamicViewportErrorInStaticRoute, uncachedDataExplanation],
    [createNonPrerenderableViewportErrorInStaticRoute, combinedDataExplanation],
  ] as const)(
    'preserves the primary guidance for %p',
    (createError, explanation) => {
      expect(createError(ROUTE).message.split('\n\n')[1]).toBe(explanation)
    }
  )

  it.each([
    [createRuntimeBodyErrorInStaticRoute, 'static-route', 'runtime'],
    [createDynamicBodyErrorInStaticRoute, 'static-route', 'dynamic'],
    [createNonPrerenderableBodyErrorInStaticRoute, 'static-route', 'dynamic'],
    [createRuntimeMetadataErrorInStaticRoute, 'static-metadata', 'runtime'],
    [createDynamicMetadataErrorInStaticRoute, 'static-metadata', 'dynamic'],
    [
      createNonPrerenderableMetadataErrorInStaticRoute,
      'static-metadata',
      'dynamic',
    ],
    [createRuntimeViewportErrorInStaticRoute, 'static-viewport', 'runtime'],
    [createDynamicViewportErrorInStaticRoute, 'static-viewport', 'dynamic'],
    [
      createNonPrerenderableViewportErrorInStaticRoute,
      'static-viewport',
      'dynamic',
    ],
  ] as const)('classifies %p as %s (%s)', (createError, kind, variant) => {
    const error = createError(ROUTE)
    expect(getBlockingRouteErrorDetails(error)).toEqual({
      type: 'static-route',
      kind,
      variant,
      headline: error.message.split('\n')[0].replace(`Route "${ROUTE}": `, ''),
    })
    // This is a build constraint, not optional instant-navigation validation.
    expect(isInstantNavigationError(error)).toBe(false)
    const cards = getCards(kind, variant)
    expect(cards.length).toBeGreaterThan(0)
    expect(cards.map((card) => card.group)).not.toContain('stream')
    expect(cards.map((card) => card.group)).not.toContain('block')
    // Combined messages can offer two conditional remedies in the Cache group.
    expect(cards.map((card) => card.group)).toEqual([
      ...new Set(
        Array.from(
          error.message.matchAll(/^\s*-\s*\[([a-z-]+)\]/gm),
          (match) => match[1]
        )
      ),
    ])
    for (const card of cards) {
      expect(card.link?.split('#')[0]).toBe(
        getStaticRouteDocsUrl(kind, variant)
      )
    }
  })

  it.each(['static-route', 'static-metadata', 'static-viewport'] as const)(
    'filters the cache card for connection() in %s',
    (kind) => {
      const cause = deriveCauseFromCodeFrame(
        kind,
        'dynamic',
        '> 4 | await connection()'
      )
      expect(cause).toBe('connection')
      expect(
        getCards(kind, 'dynamic', cause).map((card) => card.group)
      ).not.toContain('cache')
    }
  )
})

describe('short-lived cache diagnostics', () => {
  it('describes an App Shell exclusion without claiming prerendering failed', () => {
    const error = createShortLivedCacheError(ROUTE, 'viewport', false, true)
    expect(error.message.split('\n\n')[1]).toBe(
      CACHE_STAGE_VIEWPORT_EXPLANATION
    )
    expect(getBlockingRouteErrorDetails(error)).toMatchObject({
      type: 'dynamic-viewport',
      variant: 'short-cache',
      explanation: CACHE_STAGE_VIEWPORT_EXPLANATION,
    })
  })

  it('uses the existing context explanation and scoped docs link in the overlay', () => {
    for (const kind of [
      'blocking-route',
      'metadata',
      'viewport',
      'static-route',
      'static-metadata',
      'static-viewport',
    ] as const) {
      const html = renderToStaticMarkup(
        createElement(InstantHeaderExplanation, {
          kind,
          variant: 'short-cache',
        })
      )
      expect(html.replace(/&#x27;/g, "'")).toContain(EXPLANATIONS[kind])
      expect(html).toContain(
        `https://nextjs.org/docs/messages/${kind.startsWith('static-') ? 'static-short-lived-cache' : 'short-lived-cache'}#${kind.endsWith('metadata') ? 'metadata' : kind.endsWith('viewport') ? 'viewport' : 'route-content'}`
      )
      expect(html).not.toContain('cacheLife')
      expect(html).not.toContain('300')
    }
  })

  it.each([false, true])(
    'explains the blocked body output (navigation: %s)',
    (inNavigation) => {
      const message = createShortLivedCacheError(
        ROUTE,
        'body',
        false,
        inNavigation
      ).message
      expect(message.split('\n')[0]).toBe(
        `Route "${ROUTE}": Next.js encountered a short-lived cache during ${inNavigation ? 'prerendering or a navigation' : 'prerendering'}.`
      )
      expect(message.split('\n\n')[1]).toContain(
        inNavigation
          ? 'prevents the navigation from being instant'
          : 'prevents the route from being prerendered'
      )
      expect(message).not.toContain('seconds')
    }
  )

  it.each(['metadata', 'viewport'] as const)(
    'preserves inline code in %s headlines',
    (scope) => {
      for (const fullyStatic of [false, true]) {
        const error = createShortLivedCacheError(ROUTE, scope, fullyStatic)
        const html = renderToStaticMarkup(
          formatErrorHeadline(error.message.split('\n')[0])
        )
        expect(html).toContain(
          `<code>generate${scope === 'metadata' ? 'Metadata' : 'Viewport'}()</code>`
        )
        expect(html).not.toContain('`')
      }
    }
  )

  it.each(['body', 'metadata', 'viewport'] as const)(
    'selects cache guidance for %s with and without ensureStatic',
    (scope) => {
      for (const fullyStatic of [false, true]) {
        const error = createShortLivedCacheError(ROUTE, scope, fullyStatic)
        const details = getBlockingRouteErrorDetails(error)
        expect(details).toMatchObject({ variant: 'short-cache' })
        expect(details?.type).toBe(
          fullyStatic
            ? 'static-route'
            : scope === 'body'
              ? 'blocking-route'
              : `dynamic-${scope}`
        )
        expect(error.message).not.toContain('300 seconds')
        expect(error.message).not.toContain('`stale`')
        expect(error.message).not.toContain('`revalidate`')
        expect(error.message).toContain(
          '  - [cache] Increase the cache lifetime'
        )
        expect(error.message).toContain(
          `Learn more: https://nextjs.org/docs/messages/${fullyStatic ? 'static-short-lived-cache' : 'short-lived-cache'}#${scope === 'body' ? 'route-content' : scope}`
        )
        expect(error.message).not.toContain('params')
        expect(error.message).not.toContain('searchParams')
      }
    }
  )
})

it('keeps short-stale App Shell findings as Instant Insights', () => {
  for (const scope of ['body', 'metadata', 'viewport'] as const) {
    const error = createShortLivedCacheError(ROUTE, scope, false, true)
    expect(isInstantNavigationError(error)).toBe(true)
    expect(
      getErrorTypeLabel(error, 'console', getBlockingRouteErrorDetails(error)!)
    ).toBe('Instant')
  }
})

it('offers both conditional Cache remedies when the build cannot identify the cause', () => {
  const cases = [
    [
      createDynamicOrRuntimeBodyError,
      'blocking-route',
      'short-lived-cache#route-content',
    ],
    [
      createDynamicOrRuntimeMetadataError,
      'metadata',
      'short-lived-cache#metadata',
    ],
    [
      createDynamicOrRuntimeViewportError,
      'viewport',
      'short-lived-cache#viewport',
    ],
    [
      createNonPrerenderableBodyErrorInStaticRoute,
      'static-route',
      'static-short-lived-cache#route-content',
    ],
    [
      createNonPrerenderableMetadataErrorInStaticRoute,
      'static-metadata',
      'static-short-lived-cache#metadata',
    ],
    [
      createNonPrerenderableViewportErrorInStaticRoute,
      'static-viewport',
      'static-short-lived-cache#viewport',
    ],
  ] as const
  for (const [createError, kind, page] of cases) {
    const message = createError(ROUTE).message
    const remedies = message
      .split('Ways to fix this:\n')[1]
      .split('\n\n')[0]
      .split('\n')
    const cardGroups = new Set(
      (['runtime', 'dynamic', 'short-cache'] as const).flatMap((variant) =>
        getCards(kind, variant).map((card) => card.group)
      )
    )
    expect(
      [
        ...new Set(remedies.map((line) => line.match(/\[([a-z-]+)\]/)![1])),
      ].sort()
    ).toEqual([...cardGroups].sort())
    const cacheOptions = remedies.filter((line) =>
      line.startsWith('  - [cache]')
    )
    expect(cacheOptions).toHaveLength(2)
    expect(cacheOptions[0]).toMatch(
      /^ {2}- \[cache\] For uncached data(?: \([^)]*\))?: /
    )
    expect(cacheOptions[0]).toContain('"use cache"')
    expect(cacheOptions[0]).toContain('(does not apply to `connection()`)')
    expect(cacheOptions[1]).toBe(
      `  - [cache] For short-lived caches: increase the cache lifetime. See https://nextjs.org/docs/messages/${page}`
    )
    expect(remedies.indexOf(cacheOptions[1])).toBe(
      remedies.indexOf(cacheOptions[0]) + 1
    )
    expect(message).not.toContain('300 seconds')
  }
})

it('keeps Cache remedies specific when validation identifies the cause', () => {
  for (const createError of [
    createRuntimeBodyError,
    createRuntimeMetadataError,
    createRuntimeViewportError,
    createRuntimeBodyErrorInStaticRoute,
    createRuntimeMetadataErrorInStaticRoute,
    createRuntimeViewportErrorInStaticRoute,
  ]) {
    expect(
      createError(ROUTE)
        .message.split('\n')
        .filter((line) => line.startsWith('  - [cache]'))
    ).toEqual([])
  }
  for (const createError of [
    createDynamicBodyError,
    createDynamicMetadataError,
    createDynamicViewportError,
    createDynamicBodyErrorInStaticRoute,
    createDynamicMetadataErrorInStaticRoute,
    createDynamicViewportErrorInStaticRoute,
  ]) {
    const cacheOptions = createError(ROUTE)
      .message.split('\n')
      .filter((line) => line.startsWith('  - [cache]'))
    expect(cacheOptions).toHaveLength(1)
    expect(cacheOptions[0]).toContain('"use cache"')
    expect(cacheOptions[0]).not.toContain('cacheLife')
  }
  for (const scope of ['body', 'metadata', 'viewport'] as const) {
    for (const fullyStatic of [false, true]) {
      const cacheOptions = createShortLivedCacheError(ROUTE, scope, fullyStatic)
        .message.split('\n')
        .filter((line) => line.startsWith('  - [cache]'))
      expect(cacheOptions).toEqual(['  - [cache] Increase the cache lifetime'])
    }
  }
})
