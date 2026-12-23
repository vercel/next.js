import type { AsyncLocalStorage } from 'async_hooks'
import type {
  RequestInsightProxyStatus,
  RequestInsightSource,
} from '../../../shared/lib/request-insights'
import { getOrCreateGlobalAsyncLocalStorage } from '../../app-render/async-local-storage'
import {
  getValidatedDevHtmlRequestId,
  getValidatedDevRequestId,
} from '../dev-request-id'

export type RequestInsightsIdentity = Readonly<{
  // This is a server-owned storage key. Browser-provided IDs are only used by
  // the development debug channel and must never become Request Insights keys.
  requestId: string
  debugRequestId?: string
  source?: RequestInsightSource
  proxyStatus?: RequestInsightProxyStatus
  htmlRequestId: string
  url: string | undefined
}>

const REQUEST_ID_ALPHABET =
  '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'

let cachedNodeRequestIdGenerator: (() => string) | undefined

// Use alphanumeric IDs in Node.js so Request Insights IDs never start with `-`
// and collide with CLI option parsing (Edge UUIDs already begin with hex).
export function createRequestInsightsId(): string {
  if (process.env.NEXT_RUNTIME === 'edge') {
    return crypto.randomUUID()
  } else {
    if (!cachedNodeRequestIdGenerator) {
      const { customAlphabet } =
        require('next/dist/compiled/nanoid') as typeof import('next/dist/compiled/nanoid')
      cachedNodeRequestIdGenerator = customAlphabet(REQUEST_ID_ALPHABET, 21)
    }
    return cachedNodeRequestIdGenerator()
  }
}

export function resolveRequestInsightsIdentity({
  previousIdentity,
  requestIdHeader,
  htmlRequestIdHeader,
  url,
  createRequestId = createRequestInsightsId,
}: {
  previousIdentity: RequestInsightsIdentity | undefined
  requestIdHeader: string | string[] | undefined
  htmlRequestIdHeader: string | string[] | undefined
  url: string | undefined
  createRequestId?: () => string
}): RequestInsightsIdentity {
  if (previousIdentity) {
    return previousIdentity
  }

  const requestId = createRequestId()
  const identity = {
    requestId,
    debugRequestId: getValidatedDevRequestId(requestIdHeader),
    htmlRequestId:
      getValidatedDevHtmlRequestId(htmlRequestIdHeader) ?? requestId,
    url,
  }

  if (process.env.__NEXT_DEV_SERVER) {
    const { startRequestInsight } =
      require('./request-insights') as typeof import('./request-insights')
    startRequestInsight(identity)
    return identity
  } else {
    return identity
  }
}

// This storage covers the part of BaseServer request handling that runs before
// App Render creates workAsyncStorage. Once available, workStore remains the
// primary identity source for locally recorded spans.
function getRequestInsightsIdentityStorage(): AsyncLocalStorage<RequestInsightsIdentity> {
  return getOrCreateGlobalAsyncLocalStorage('request-insights-identity-storage')
}

export function runWithRequestInsightsIdentity<T>(
  identity: RequestInsightsIdentity,
  fn: () => T
): T {
  return getRequestInsightsIdentityStorage().run(identity, fn)
}

export function getRequestInsightsIdentity():
  | RequestInsightsIdentity
  | undefined {
  return getRequestInsightsIdentityStorage().getStore()
}
