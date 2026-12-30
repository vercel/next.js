'use client'

import type { ParsedUrlQuery } from 'querystring'
import type { Params } from '../../server/request/params'
import { LayoutRouterContext } from '../../shared/lib/app-router-context.shared-runtime'
import { use } from 'react'
import { SearchParamsContext } from '../../shared/lib/hooks-client-context.shared-runtime'
import {
  createClientParams,
  createClientSearchParams,
} from './client-boundary-params'

/**
 * When the Page is a client component we send the params and searchParams to this client wrapper
 * where they are turned into dynamically tracked values before being passed to the actual Page component.
 *
 * additionally we may send promises representing the params and searchParams. We don't ever use these passed
 * values but it can be necessary for the sender to send a Promise that doesn't resolve in certain situations.
 * It is up to the caller to decide if the promises are needed.
 */
export function ClientPageRoot({
  Component,
  serverProvidedParams,
}: {
  Component: React.ComponentType<any>
  serverProvidedParams: null | {
    searchParams: ParsedUrlQuery
    params: Params
    promises: Array<Promise<any>> | null
  }
}) {
  let searchParams: ParsedUrlQuery
  let params: Params
  if (serverProvidedParams !== null) {
    searchParams = serverProvidedParams.searchParams
    params = serverProvidedParams.params
  } else {
    params = use(LayoutRouterContext)?.parentParams ?? {}
    searchParams = {}
    for (const [key, value] of use(SearchParamsContext)!.entries()) {
      const existing = searchParams[key]
      if (existing === undefined) searchParams[key] = value
      else if (Array.isArray(existing)) existing.push(value)
      else searchParams[key] = [existing, value]
    }
  }

  return (
    <Component
      params={createClientParams(params)}
      searchParams={createClientSearchParams(searchParams)}
    />
  )
}
