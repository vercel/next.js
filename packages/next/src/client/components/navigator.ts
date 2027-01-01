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
import {
  type ClientNavigationRuntime,
  getLoadedNavigationRuntime,
  loadNavigationRuntime,
} from './lazy-navigation-runtime'

function runNav(fn: (nav: ClientNavigationRuntime) => void): void {
  const sync = getLoadedNavigationRuntime()
  if (sync !== null) {
    fn(sync)
  } else {
    startTransition(async () => fn(await loadNavigationRuntime()))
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
  startTransition(async () =>
    (await loadNavigationRuntime()).navigate(
      href,
      navigateType,
      scrollBehavior,
      linkInstanceRef,
      transitionTypes,
      prefetchIntent
    )
  )
}

export function push(href: string, options?: NavigateOptions): void {
  assertNotJavaScriptURL(href)
  runNav((nav) => nav.push(href, options))
}

export function replace(href: string, options?: NavigateOptions): void {
  assertNotJavaScriptURL(href)
  runNav((nav) => nav.replace(href, options))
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
  runNav((nav) => nav.traverse(href, historyState))
}

export function restore(
  url: URL,
  historyState: AppHistoryState | undefined
): void {
  runNav((nav) => nav.restore(url, historyState))
}

export function refresh(): void {
  runNav((nav) => nav.refresh())
}

export function hmrRefresh(): void {
  if (process.env.NODE_ENV !== 'development') {
    throw new Error(
      'hmrRefresh can only be used in development mode. Please use refresh instead.'
    )
  }
  getLoadedNavigationRuntime()!.hmrRefresh()
}
