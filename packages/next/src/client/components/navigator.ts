'use turbopack: no side effects'

import { startTransition } from 'react'
import type {
  AppHistoryState,
  NavigateAction,
  ScrollBehavior,
} from './router-reducer/router-reducer-types'
import type {
  NavigateOptions,
  PreparedNavigation,
} from '../../shared/lib/app-router-context.shared-runtime'
import type { LinkInstance } from './links'
import type { RouterTransitionPrefetchIntent } from '../router-transition-types'
import { assertNotJavaScriptURL } from '../lib/javascript-url'
import { addBasePath } from '../add-base-path'
import {
  type ClientNavigationRuntime,
  getLoadedNavigationRuntime,
  loadNavigationRuntime,
} from './lazy-navigation-runtime'

function setPendingNavUrl(href: string): void {
  if (process.env.__NEXT_APP_NAV_FAIL_HANDLING) {
    try {
      window.next.__pendingUrl = new URL(addBasePath(href), location.href)
    } catch {}
  }
}

function hardNavigate(href: string, replaceHistory: boolean): void {
  const url = new URL(addBasePath(href), location.href)
  window.location[replaceHistory ? 'replace' : 'assign'](url.href)
}

function runNav(
  fn: (nav: ClientNavigationRuntime) => void,
  onError?: () => void
): void {
  const sync = getLoadedNavigationRuntime()
  if (sync !== null) {
    fn(sync)
  } else {
    startTransition(async () => {
      let nav: ClientNavigationRuntime
      try {
        nav = await loadNavigationRuntime()
      } catch (err) {
        if (onError) {
          onError()
          return
        }
        throw err
      }
      fn(nav)
    })
  }
}

export function navigate(
  href: string,
  navigateType: NavigateAction['navigateType'],
  scrollBehavior: ScrollBehavior,
  linkInstanceRef: LinkInstance | null,
  transitionTypes: string[] | undefined,
  prefetchIntent: RouterTransitionPrefetchIntent | null
): void {
  const sync = getLoadedNavigationRuntime()
  if (sync !== null) {
    sync.navigate(
      href,
      navigateType,
      scrollBehavior,
      linkInstanceRef,
      transitionTypes,
      prefetchIntent
    )
    return
  }
  assertNotJavaScriptURL(href)
  setPendingNavUrl(href)
  runNav(
    (nav) =>
      nav.navigate(
        href,
        navigateType,
        scrollBehavior,
        linkInstanceRef,
        transitionTypes,
        prefetchIntent
      ),
    () => hardNavigate(href, navigateType === 'replace')
  )
}

export function push(href: string, options?: NavigateOptions): void {
  assertNotJavaScriptURL(href)
  if (getLoadedNavigationRuntime() === null) {
    setPendingNavUrl(href)
  }
  runNav(
    (nav) => nav.push(href, options),
    () => hardNavigate(href, false)
  )
}

export function replace(href: string, options?: NavigateOptions): void {
  assertNotJavaScriptURL(href)
  if (getLoadedNavigationRuntime() === null) {
    setPendingNavUrl(href)
  }
  runNav(
    (nav) => nav.replace(href, options),
    () => hardNavigate(href, true)
  )
}

export function prepare(href: string): PreparedNavigation {
  const sync = getLoadedNavigationRuntime()
  if (sync !== null) return sync.prepare(href)
  throw new Error(
    '`router.experimental_prepare()` requires `experimental.prepareNavigation`.'
  )
}

export function traverse(
  href: string,
  historyState: AppHistoryState | undefined
): void {
  runNav(
    (nav) => nav.traverse(href, historyState),
    () => window.location.reload()
  )
}

export function restore(
  url: URL,
  historyState: AppHistoryState | undefined
): void {
  runNav(
    (nav) => nav.restore(url, historyState),
    () => {
      if (url.href === window.location.href) {
        window.location.reload()
      } else {
        window.location.replace(url.href)
      }
    }
  )
}

export function refresh(): void {
  runNav(
    (nav) => nav.refresh(),
    () => window.location.reload()
  )
}

export function hmrRefresh(): void {
  if (process.env.NODE_ENV !== 'development') {
    throw new Error(
      'hmrRefresh can only be used in development mode. Please use refresh instead.'
    )
  }
  getLoadedNavigationRuntime()!.hmrRefresh()
}
