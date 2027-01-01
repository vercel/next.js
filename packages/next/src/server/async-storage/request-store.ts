import type { BaseNextRequest, BaseNextResponse } from '../base-http'
import type { IncomingHttpHeaders } from 'http'
import type { RequestStore } from '../app-render/work-unit-async-storage.external'
import type { RenderOpts } from '../app-render/types'
import type { NextRequest } from '../web/spec-extension/request'
import type { __ApiPreviewProps } from '../api-utils'

import {
  FLIGHT_HEADERS,
  NEXT_HTML_REQUEST_ID_HEADER,
  NEXT_REQUEST_ID_HEADER,
} from '../../client/components/app-router-headers'
import {
  HeadersAdapter,
  type ReadonlyHeaders,
} from '../web/spec-extension/adapters/headers'
import {
  MutableRequestCookiesAdapter,
  RequestCookiesAdapter,
  responseCookiesToRequestCookies,
  createCookiesWithMutableAccessCheck,
  type ReadonlyRequestCookies,
} from '../web/spec-extension/adapters/request-cookies'
import { ResponseCookies, RequestCookies } from '../web/spec-extension/cookies'
import { DraftModeProvider } from './draft-mode-provider'
import { splitCookiesString } from '../web/utils'
import type { ServerComponentsHmrCache } from '../response-cache'
import type { ResumeDataCache } from '../resume-data-cache/resume-data-cache'
import type { Params } from '../request/params'
import type { ImplicitTags } from '../lib/implicit-tags'

/**
 * Internal request headers that userland `headers()` must not expose. They stay
 * on the shared request headers for framework plumbing.
 *
 * Every internal header that the client can send must be listed here. The
 * sealed userland view reads through to the shared request headers, so an
 * omission leaks the header to userland.
 *
 * The names are lowercased because `HeadersAdapter.seal` matches them in
 * lowercase.
 */
const HIDDEN_REQUEST_HEADERS: ReadonlySet<string> = new Set(
  [
    ...FLIGHT_HEADERS,
    // The client sends these dev-only request IDs so the server can route debug
    // information back to the originating request. Like the flight headers,
    // they are internal plumbing.
    NEXT_REQUEST_ID_HEADER,
    NEXT_HTML_REQUEST_ID_HEADER,
  ].map((header) => header.toLowerCase())
)

function getHeaders(headers: Headers | IncomingHttpHeaders): ReadonlyHeaders {
  // The sealed userland view must not copy the request headers.
  // `HeadersAdapter.from` returns a `Headers` instance unchanged, so the view
  // reads through to `NextRequest.headers`. A copy detaches `headers()` from
  // the writes that Proxy makes to `NextRequest.headers` afterwards.
  //
  // The view must also not delete the internal headers. Because
  // `HeadersAdapter.from` does not copy, a delete removes them from the shared
  // `req.headers`. The dev server reads the request-id headers from the raw
  // request again, for example when it renders a redirect target after a server
  // action. Their removal breaks the dev debug channel routing.
  return HeadersAdapter.seal(
    HeadersAdapter.from(headers),
    HIDDEN_REQUEST_HEADERS
  )
}

function getMutableCookies(
  headers: Headers | IncomingHttpHeaders,
  onUpdateCookies?: (cookies: string[]) => void
): ResponseCookies {
  const cookies = new RequestCookies(HeadersAdapter.from(headers))
  return MutableRequestCookiesAdapter.wrap(cookies, onUpdateCookies)
}

export type WrapperRenderOpts = Partial<Pick<RenderOpts, 'onUpdateCookies'>> & {
  previewProps?: __ApiPreviewProps
}

type RequestContext = RequestResponsePair & {
  /**
   * The URL of the request. This only specifies the pathname and the search
   * part of the URL. This is only undefined when generating static paths (ie,
   * there is no request in progress, nor do we know one).
   */
  url: {
    /**
     * The pathname of the requested URL.
     */
    pathname: string

    /**
     * The search part of the requested URL. If the request did not provide a
     * search part, this will be an empty string.
     */
    search?: string
  }
  phase: RequestStore['phase']
  renderOpts?: WrapperRenderOpts
  isHmrRefresh?: boolean
  serverComponentsHmrCache?: ServerComponentsHmrCache
  implicitTags: ImplicitTags
}

type RequestResponsePair =
  | { req: BaseNextRequest; res: BaseNextResponse } // for an app page
  | { req: NextRequest; res: undefined } // in an api route or middleware

/**
 * The fields the request store actually reads from `req` / `res`. Decoupling
 * the store's construction from `IncomingMessage` / `BaseNextRequest` /
 * `NextRequest` lets it be built without a real `req`/`res` (e.g. by the `'use
 * cache'` deadlock probe worker, which only has a serializable snapshot of the
 * outer request).
 */
export type RequestStoreInputs = {
  phase: RequestStore['phase']
  /**
   * Raw headers, either as a Web `Headers` instance or Node's
   * `IncomingHttpHeaders`.
   */
  headers: Headers | IncomingHttpHeaders
  /**
   * Called whenever userspace mutates cookies (via `cookies().set(...)` etc.).
   * Real renders wire this to `res.setHeader('Set-Cookie', cookies)`. Pass
   * `undefined` for callers without a response (e.g. probe workers). Cookie
   * writes during `'render'` are still gated by
   * `MutableRequestCookiesAdapter`'s phase guard, so leaving this off doesn't
   * silently accept writes that would otherwise be rejected.
   */
  onUpdateCookies: ((cookies: string[]) => void) | undefined
  url: { pathname: string; search?: string }
  rootParams: Params
  implicitTags: ImplicitTags | (() => ImplicitTags)
  resumeDataCache: ResumeDataCache | null
  previewProps: WrapperRenderOpts['previewProps']
  isHmrRefresh: boolean | undefined
  serverComponentsHmrCache: ServerComponentsHmrCache | undefined
  /**
   * The hash of the most recent server component change (dev only). Included in
   * `"use cache"` cache keys so that cached entries are revalidated after an
   * edit, for every client, regardless of whether it runs the HMR client.
   */
  hmrRefreshHash: string | undefined
  stagedFallbackParams: ReadonlySet<string> | null | undefined
}

/**
 * If middleware set cookies in this request (indicated by `x-middleware-set-cookie`),
 * then merge those into the existing cookie object, so that when `cookies()` is accessed
 * it's able to read the newly set cookies.
 */
function mergeMiddlewareCookies(
  headers: Headers | IncomingHttpHeaders,
  existingCookies: RequestCookies | ResponseCookies
) {
  // TODO: this only fires for `IncomingHttpHeaders`; `Headers` instances
  // silently fall through (the `in` check and bracket access don't reach header
  // values stored in internal slots). Confirm whether edge / Web `Headers`
  // callers need this merge or already handle it elsewhere.
  if (
    'x-middleware-set-cookie' in headers &&
    typeof headers['x-middleware-set-cookie'] === 'string'
  ) {
    const setCookieValue = headers['x-middleware-set-cookie']
    const responseHeaders = new Headers()

    for (const cookie of splitCookiesString(setCookieValue)) {
      responseHeaders.append('set-cookie', cookie)
    }

    const responseCookies = new ResponseCookies(responseHeaders)

    // Transfer cookies from ResponseCookies to RequestCookies
    for (const cookie of responseCookies.getAll()) {
      existingCookies.set(cookie)
    }
  }
}

export function createRequestStoreForRender(
  headers: IncomingHttpHeaders,
  res: RequestContext['res'],
  url: RequestContext['url'],
  rootParams: Params,
  implicitTags: RequestContext['implicitTags'],
  onUpdateCookies: RenderOpts['onUpdateCookies'],
  previewProps: WrapperRenderOpts['previewProps'],
  isHmrRefresh: RequestContext['isHmrRefresh'],
  serverComponentsHmrCache: RequestContext['serverComponentsHmrCache'],
  resumeDataCache: ResumeDataCache | null,
  stagedFallbackParams: ReadonlySet<string> | null,
  hmrRefreshHash: string | undefined
): RequestStore {
  return createRequestStore({
    // Pages start in render phase by default
    phase: 'render',
    headers,
    onUpdateCookies:
      onUpdateCookies ??
      (res
        ? (cookies: string[]) => {
            res.setHeader('Set-Cookie', cookies)
          }
        : undefined),
    url,
    rootParams,
    implicitTags,
    resumeDataCache,
    previewProps,
    isHmrRefresh,
    serverComponentsHmrCache,
    hmrRefreshHash,
    stagedFallbackParams,
  })
}

export function createRequestStoreForAPI(
  req: RequestContext['req'],
  url: RequestContext['url'],
  implicitTags: ImplicitTags | (() => ImplicitTags),
  onUpdateCookies: RenderOpts['onUpdateCookies'],
  previewProps: WrapperRenderOpts['previewProps'],
  hmrRefreshHash: string | undefined
): RequestStore {
  return createRequestStore({
    // API routes start in action phase by default
    phase: 'action',
    headers: req.headers,
    onUpdateCookies,
    url,
    rootParams: {},
    implicitTags,
    resumeDataCache: null,
    previewProps,
    isHmrRefresh: false,
    serverComponentsHmrCache: undefined,
    hmrRefreshHash,
    stagedFallbackParams: null,
  })
}

/**
 * Build a `RequestStore` from a serializable, request-shaped input. Used
 * directly by the existing `createRequestStoreForRender` /
 * `createRequestStoreForAPI` wrappers, and by side-process consumers like the
 * `'use cache'` deadlock probe worker that don't have a real `req`/`res` pair
 * but do have a forwarded snapshot of the outer request's headers etc.
 */
const REQUEST_STORE_IMPL = Symbol('next.requestStoreImpl')

class RequestStoreImpl implements RequestStore {
  public readonly type = 'request' as const
  public phase: RequestStore['phase']
  public readonly url: { readonly pathname: string; readonly search: string }
  public readonly rootParams: Params
  public resumeDataCache: ResumeDataCache | null
  public readonly isHmrRefresh?: boolean
  public readonly serverComponentsHmrCache?: ServerComponentsHmrCache
  public readonly hmrRefreshHash?: string
  public readonly stagedFallbackParams?: ReadonlySet<string> | null
  public usedDynamic = false

  private _rawHeaders: Headers | IncomingHttpHeaders
  private _onUpdateCookies: ((cookies: string[]) => void) | undefined
  private _previewProps: WrapperRenderOpts['previewProps']
  private _implicitTagsSource: ImplicitTags | (() => ImplicitTags)
  private _implicitTags: ImplicitTags | undefined
  private _headers: ReadonlyHeaders | undefined
  private _cookies: ReadonlyRequestCookies | undefined
  private _mutableCookies: ResponseCookies | undefined
  private _userspaceMutableCookies: ResponseCookies | undefined
  private _draftMode: DraftModeProvider | undefined

  readonly [REQUEST_STORE_IMPL] = true

  constructor(inputs: RequestStoreInputs) {
    this.phase = inputs.phase
    this.url = {
      pathname: inputs.url.pathname,
      search: inputs.url.search ?? '',
    }
    this.rootParams = inputs.rootParams
    this.resumeDataCache = inputs.resumeDataCache ?? null
    this.isHmrRefresh = inputs.isHmrRefresh
    this.serverComponentsHmrCache =
      inputs.serverComponentsHmrCache ||
      // TODO(as-any): pre-existing cast, not yet reviewed
      // eslint-disable-next-line @next/internal/no-as-any
      (globalThis as any).__serverComponentsHmrCache
    this.hmrRefreshHash = inputs.hmrRefreshHash
    this.stagedFallbackParams = inputs.stagedFallbackParams

    this._rawHeaders = inputs.headers
    this._onUpdateCookies = inputs.onUpdateCookies
    this._previewProps = inputs.previewProps
    this._implicitTagsSource = inputs.implicitTags
    if (typeof inputs.implicitTags !== 'function') {
      this._implicitTags = inputs.implicitTags
    }
  }

  get implicitTags(): ImplicitTags {
    if (!this._implicitTags) {
      this._implicitTags = (this._implicitTagsSource as () => ImplicitTags)()
    }
    return this._implicitTags
  }

  get headers(): ReadonlyHeaders {
    if (!this._headers) {
      this._headers = getHeaders(this._rawHeaders)
    }
    return this._headers
  }

  get cookies(): ReadonlyRequestCookies {
    if (!this._cookies) {
      const requestCookies = new RequestCookies(
        HeadersAdapter.from(this._rawHeaders)
      )
      mergeMiddlewareCookies(this._rawHeaders, requestCookies)
      this._cookies = RequestCookiesAdapter.seal(requestCookies)
    }
    return this._cookies
  }

  set cookies(value: ReadonlyRequestCookies) {
    this._cookies = value
  }

  get mutableCookies(): ResponseCookies {
    if (!this._mutableCookies) {
      const mutableCookies = getMutableCookies(
        this._rawHeaders,
        this._onUpdateCookies
      )
      mergeMiddlewareCookies(this._rawHeaders, mutableCookies)
      this._mutableCookies = mutableCookies
    }
    return this._mutableCookies
  }

  get userspaceMutableCookies(): ResponseCookies {
    if (!this._userspaceMutableCookies) {
      this._userspaceMutableCookies = createCookiesWithMutableAccessCheck(this)
    }
    return this._userspaceMutableCookies
  }

  get draftMode(): DraftModeProvider {
    if (!this._draftMode) {
      this._draftMode = new DraftModeProvider(
        this._previewProps,
        this._rawHeaders,
        this.cookies,
        this.mutableCookies
      )
    }
    return this._draftMode
  }

  getAccessedMutableCookiesInternal(): ResponseCookies | undefined {
    if (this._mutableCookies) return this._mutableCookies
    const h = this._rawHeaders
    if (
      'x-middleware-set-cookie' in h &&
      typeof h['x-middleware-set-cookie'] === 'string' &&
      h['x-middleware-set-cookie'].length > 0
    ) {
      return this.mutableCookies
    }
    return undefined
  }
}

export function createRequestStore(inputs: RequestStoreInputs): RequestStore {
  return new RequestStoreImpl(inputs)
}

/**
 * Returns `store.mutableCookies` only if it was already materialized (e.g. via
 * `cookies()` or `draftMode()`) or if middleware provided cookies via
 * `x-middleware-set-cookie`. Avoids triggering lazy cookie parsing and adapter
 * allocation on requests that never touch cookies.
 */
export function getAccessedMutableCookies(
  store: RequestStore
): ResponseCookies | undefined {
  if (REQUEST_STORE_IMPL in store) {
    return (store as RequestStoreImpl).getAccessedMutableCookiesInternal()
  }
  return store.mutableCookies
}

export function synchronizeMutableCookies(store: RequestStore) {
  // TODO: does this need to update headers as well?
  store.cookies = RequestCookiesAdapter.seal(
    responseCookiesToRequestCookies(store.mutableCookies)
  )
}
