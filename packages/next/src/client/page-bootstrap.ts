import '../lib/require-instrumentation-client'
import { hydrate, router } from './'
import initOnDemandEntries from './dev/on-demand-entries-client'
import { displayContent } from './dev/fouc'
import {
  connectHMR,
  addMessageListener,
} from './dev/hot-reloader/pages/websocket'
import {
  assign,
  urlQueryToSearchParams,
} from '../shared/lib/router/utils/querystring'
import {
  HMR_MESSAGE_SENT_TO_BROWSER,
  type HmrMessageSentToBrowser,
} from '../server/dev/hot-reloader-types'
import { RuntimeErrorHandler } from './dev/runtime-error-handler'
import { REACT_REFRESH_FULL_RELOAD_FROM_ERROR } from './dev/hot-reloader/shared'
import { performFullReload } from './dev/hot-reloader/pages/hot-reloader-pages'
import { dispatcher } from 'next/dist/compiled/next-devtools'

export function pageBootstrap(assetPrefix: string) {
  // Changes announced while the page's scripts are still loading before
  // hydration finishes would otherwise be dropped. Buffer them until the
  // router is ready.
  const earlyMessages: Array<HmrMessageSentToBrowser> = []
  let handleMessage = (message: HmrMessageSentToBrowser) => {
    if (
      message.type === HMR_MESSAGE_SENT_TO_BROWSER.DEV_PAGES_MANIFEST_UPDATE ||
      message.type === HMR_MESSAGE_SENT_TO_BROWSER.MIDDLEWARE_CHANGES ||
      message.type === HMR_MESSAGE_SENT_TO_BROWSER.CLIENT_CHANGES ||
      message.type === HMR_MESSAGE_SENT_TO_BROWSER.SERVER_ONLY_CHANGES
    ) {
      earlyMessages.push(message)
    }
  }
  addMessageListener((message) => handleMessage(message))
  connectHMR({ assetPrefix, path: '/_next/hmr' })

  return hydrate({ beforeRender: displayContent }).then(() => {
    initOnDemandEntries()

    let reloading = false

    // A navigation can fetch a page's data before a change to it, and finish
    // after the change was announced. A change to the current page is also
    // deferred while a navigation is in flight. Track the latest change per
    // page against the change count when the shown data was fetched.
    let serverChanges = 0
    const lastServerChangeByPage = new Map<string, number>()
    const shownServerChangesByPage = new Map<string, number>()
    let serverChangesAtNavigationStart = 0
    let routeChangeStarted = false
    let committingRouteChange = false
    let committingHashChange = false
    let activeRefresh: Promise<unknown> | null = null

    function refreshPageData() {
      console.log('Refreshing page data due to server-side change')
      dispatcher.buildingIndicatorShow()
      const clearIndicator = dispatcher.buildingIndicatorHide

      const refresh = router
        .replace(
          router.pathname +
            '?' +
            String(
              assign(
                urlQueryToSearchParams(router.query),
                new URLSearchParams(location.search)
              )
            ),
          router.asPath,
          { scroll: false }
        )
        .catch(() => {
          // trigger hard reload when failing to refresh data
          // to show error overlay properly
          location.reload()
        })
        .finally(() => {
          if (activeRefresh === refresh) activeRefresh = null
          clearIndicator()
        })
      activeRefresh = refresh
    }

    function refreshIfChangedDuringNavigation() {
      if (reloading) return
      if (
        (lastServerChangeByPage.get(router.pathname) ?? 0) >
        (shownServerChangesByPage.get(router.pathname) ?? 0)
      ) {
        refreshPageData()
      }
    }

    router.events.on('routeChangeStart', () => {
      routeChangeStarted = true
      serverChangesAtNavigationStart = serverChanges
    })

    router.events.on('beforeHistoryChange', () => {
      if (routeChangeStarted) {
        committingRouteChange = true
        routeChangeStarted = false
      }
    })

    router.events.on(
      'routeChangeComplete',
      (_url: string, { shallow }: { shallow: boolean }) => {
        routeChangeStarted = false
        committingRouteChange = false
        activeRefresh = null
        // A shallow navigation does not fetch the page's data.
        if (!shallow) {
          shownServerChangesByPage.set(
            router.pathname,
            serverChangesAtNavigationStart
          )
        }
        refreshIfChangedDuringNavigation()
      }
    )

    router.events.on('hashChangeStart', () => {
      committingHashChange = true
    })

    router.events.on('hashChangeComplete', () => {
      committingHashChange = false
      if (!router.clc && !activeRefresh) {
        refreshIfChangedDuringNavigation()
      }
    })

    // A navigation that is canceled or errors leaves the current page
    // displayed, whose change was deferred while navigating. A replacement
    // navigation starts before the timer fires.
    router.events.on('routeChangeError', () => {
      routeChangeStarted = false
      committingRouteChange = false
      committingHashChange = false
      activeRefresh = null
      setTimeout(() => {
        if (
          !committingRouteChange &&
          !committingHashChange &&
          !router.clc &&
          !activeRefresh
        ) {
          refreshIfChangedDuringNavigation()
        }
      })
    })

    handleMessage = (message) => {
      if (reloading) return

      switch (message.type) {
        case HMR_MESSAGE_SENT_TO_BROWSER.SERVER_ERROR: {
          const errorObject = JSON.parse(message.errorJSON)
          const error = new Error(errorObject.message)
          error.stack = errorObject.stack
          throw error
        }
        case HMR_MESSAGE_SENT_TO_BROWSER.RELOAD_PAGE:
          // Already handled by hot-middleware-client's guarded listener, even
          // before hydration. A second reload here can restart that navigation.
          break
        case HMR_MESSAGE_SENT_TO_BROWSER.DEV_PAGES_MANIFEST_UPDATE: {
          fetch(
            `${assetPrefix}/_next/static/development/_devPagesManifest.json`
          )
            .then((res) => res.json())
            .then((manifest) => {
              window.__DEV_PAGES_MANIFEST = manifest
            })
            .catch((err) => {
              console.log(`Failed to fetch devPagesManifest`, err)
            })
          break
        }
        case HMR_MESSAGE_SENT_TO_BROWSER.MIDDLEWARE_CHANGES: {
          reloading = true
          return window.location.reload()
        }
        case HMR_MESSAGE_SENT_TO_BROWSER.CLIENT_CHANGES: {
          // This is used in `../server/dev/turbopack-utils.ts`.
          const isOnErrorPage = window.next.router.pathname === '/_error'
          // On the error page we want to reload the page when a page was changed
          if (isOnErrorPage) {
            if (RuntimeErrorHandler.hadRuntimeError) {
              console.warn(REACT_REFRESH_FULL_RELOAD_FROM_ERROR)
            }
            reloading = true
            performFullReload(null)
          }
          break
        }
        case HMR_MESSAGE_SENT_TO_BROWSER.SERVER_ONLY_CHANGES: {
          if (RuntimeErrorHandler.hadRuntimeError) {
            console.warn(REACT_REFRESH_FULL_RELOAD_FROM_ERROR)
            reloading = true
            performFullReload(null)
            return
          }

          const { pages } = message
          serverChanges++
          for (const page of pages) {
            lastServerChangeByPage.set(page, serverChanges)
          }

          // Make sure to reload when the dev-overlay is showing for an
          // API route
          // TODO: Fix `__NEXT_PAGE` type
          if (pages.includes(router.query.__NEXT_PAGE as string)) {
            reloading = true
            return window.location.reload()
          }

          if (
            !router.clc &&
            !activeRefresh &&
            pages.includes(router.pathname)
          ) {
            refreshPageData()
          }
          break
        }
        case HMR_MESSAGE_SENT_TO_BROWSER.ADDED_PAGE:
        case HMR_MESSAGE_SENT_TO_BROWSER.REMOVED_PAGE:
        case HMR_MESSAGE_SENT_TO_BROWSER.SERVER_COMPONENT_CHANGES:
        case HMR_MESSAGE_SENT_TO_BROWSER.STATIC_PARAMS_CHANGED:
        case HMR_MESSAGE_SENT_TO_BROWSER.SYNC:
        case HMR_MESSAGE_SENT_TO_BROWSER.BUILT:
        case HMR_MESSAGE_SENT_TO_BROWSER.BUILDING:
        case HMR_MESSAGE_SENT_TO_BROWSER.TURBOPACK_MESSAGE:
        case HMR_MESSAGE_SENT_TO_BROWSER.TURBOPACK_CONNECTED:
        case HMR_MESSAGE_SENT_TO_BROWSER.ISR_MANIFEST:
        case HMR_MESSAGE_SENT_TO_BROWSER.DEVTOOLS_CONFIG:
        case HMR_MESSAGE_SENT_TO_BROWSER.VULNERABILITY_INSIGHT:
        case HMR_MESSAGE_SENT_TO_BROWSER.VERSION_INFO:
        case HMR_MESSAGE_SENT_TO_BROWSER.REACT_DEBUG_CHUNK:
        case HMR_MESSAGE_SENT_TO_BROWSER.REQUEST_CURRENT_ERROR_STATE:
        case HMR_MESSAGE_SENT_TO_BROWSER.RUNTIME_ERRORS:
        case HMR_MESSAGE_SENT_TO_BROWSER.REQUEST_PAGE_METADATA:
        case HMR_MESSAGE_SENT_TO_BROWSER.CACHE_INDICATOR:
        case HMR_MESSAGE_SENT_TO_BROWSER.REQUEST_INSIGHTS_UPDATE:
        case HMR_MESSAGE_SENT_TO_BROWSER.ERRORS_TO_SHOW_IN_BROWSER:
          // Most of these action types are handled in
          // src/client/dev/hot-reloader/pages/hot-reloader-pages.ts and
          // src/client/dev/hot-reloader/app/hot-reloader-app.tsx
          break
        default:
          message satisfies never
      }
    }

    // Coalesce multiple SERVER_ONLY_CHANGES received before hydration so the
    // page only refreshes once.
    const earlyServerOnlyPages = new Set<string>()
    for (const message of earlyMessages.splice(0)) {
      if (message.type === HMR_MESSAGE_SENT_TO_BROWSER.SERVER_ONLY_CHANGES) {
        for (const page of message.pages) {
          earlyServerOnlyPages.add(page)
        }
      } else {
        handleMessage(message)
      }
    }
    if (earlyServerOnlyPages.size > 0) {
      handleMessage({
        type: HMR_MESSAGE_SENT_TO_BROWSER.SERVER_ONLY_CHANGES,
        pages: Array.from(earlyServerOnlyPages),
      })
    }
  })
}
