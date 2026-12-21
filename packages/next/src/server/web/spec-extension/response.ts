import { stringifyCookie } from '../../web/spec-extension/cookies'
import type { I18NConfig } from '../../config-shared'
import { NextURL } from '../next-url'
import { validateURL } from '../utils'
import { ReflectAdapter } from './adapters/reflect'

import { ResponseCookies } from './cookies'

const INTERNALS = Symbol('internal response')
const RAW_BODY = Symbol.for('next.response.rawBody')
const REDIRECTS = new Set([301, 302, 303, 307, 308])

function handleMiddlewareField(
  init: MiddlewareResponseInit | undefined,
  headers: Headers
) {
  if (init?.request?.headers) {
    if (!(init.request.headers instanceof Headers)) {
      throw new Error('request.headers must be an instance of Headers')
    }

    const keys = []
    for (const [key, value] of init.request.headers) {
      headers.set('x-middleware-request-' + key, value)
      keys.push(key)
    }

    headers.set('x-middleware-override-headers', keys.join(','))
  }
}

/**
 * This class extends the [Web `Response` API](https://developer.mozilla.org/docs/Web/API/Response) with additional convenience methods.
 *
 * Read more: [Next.js Docs: `NextResponse`](https://nextjs.org/docs/app/api-reference/functions/next-response)
 */
export class NextResponse<Body = unknown> extends Response {
  [INTERNALS]: {
    cookies: ResponseCookies | undefined
    init: ResponseInit
    url?: NextURL
    body?: Body
  };
  [RAW_BODY]?: string

  constructor(body?: BodyInit | null, init: ResponseInit = {}) {
    super(body, init)

    if (typeof body === 'string') {
      this[RAW_BODY] = body
    }

    const host = init.url ? this.headers.get('host') : null
    this[INTERNALS] = {
      cookies: undefined,
      init,
      url: init.url
        ? new NextURL(init.url, {
            headers: host ? { host } : undefined,
            nextConfig: init.nextConfig,
          })
        : undefined,
    }
  }

  [Symbol.for('edge-runtime.inspect.custom')]() {
    return {
      cookies: this.cookies,
      url: this.url,
      // rest of props come from Response
      body: this.body,
      bodyUsed: this.bodyUsed,
      headers: Object.fromEntries(this.headers),
      ok: this.ok,
      redirected: this.redirected,
      status: this.status,
      statusText: this.statusText,
      type: this.type,
    }
  }

  public get body(): Response['body'] {
    this[RAW_BODY] = undefined
    return super.body
  }

  public get cookies() {
    const internals = this[INTERNALS]
    let cookiesProxy = internals.cookies
    if (cookiesProxy === undefined) {
      const headers = this.headers
      const init = internals.init
      const cookies = new ResponseCookies(headers)

      cookiesProxy = internals.cookies = new Proxy(cookies, {
        get(target, prop, receiver) {
          switch (prop) {
            case 'delete':
            case 'set': {
              return (...args: [string, string]) => {
                const result = Reflect.apply(target[prop], target, args)
                const newHeaders = new Headers(headers)

                if (result instanceof ResponseCookies) {
                  headers.set(
                    'x-middleware-set-cookie',
                    result
                      .getAll()
                      .map((cookie) => stringifyCookie(cookie))
                      .join(',')
                  )
                }

                handleMiddlewareField(init, newHeaders)
                return result
              }
            }
            default:
              return ReflectAdapter.get(target, prop, receiver)
          }
        },
      })
    }
    return cookiesProxy
  }

  static json<JsonBody>(
    body: JsonBody,
    init?: ResponseInit
  ): NextResponse<JsonBody> {
    const serialized = JSON.stringify(body)
    if (serialized === undefined) {
      throw new TypeError('Value is not JSON serializable')
    }
    const headers = new Headers(init?.headers)
    if (!headers.has('content-type')) {
      headers.set('content-type', 'application/json')
    }
    // Preserve inherited getters (e.g. when a Response instance is passed as
    // init) alongside own ResponseInit properties, matching Fetch dictionary
    // conversion semantics.
    const nextInit: ResponseInit = {
      ...init,
      headers,
      ...(init?.status !== undefined ? { status: init.status } : undefined),
      ...(init?.statusText !== undefined
        ? { statusText: init.statusText }
        : undefined),
      ...(init?.nextConfig !== undefined
        ? { nextConfig: init.nextConfig }
        : undefined),
    }
    return new NextResponse(serialized, nextInit)
  }

  static redirect(url: string | NextURL | URL, init?: number | ResponseInit) {
    const status = typeof init === 'number' ? init : (init?.status ?? 307)
    if (!REDIRECTS.has(status)) {
      throw new RangeError(
        'Failed to execute "redirect" on "response": Invalid status code'
      )
    }
    const initObj = typeof init === 'object' ? init : {}
    const headers = new Headers(initObj?.headers)
    headers.set('Location', validateURL(url))

    return new NextResponse(null, {
      ...initObj,
      headers,
      status,
    })
  }

  static rewrite(
    destination: string | NextURL | URL,
    init?: MiddlewareResponseInit
  ) {
    const headers = new Headers(init?.headers)
    headers.set('x-middleware-rewrite', validateURL(destination))

    handleMiddlewareField(init, headers)
    return new NextResponse(null, { ...init, headers })
  }

  static next(init?: MiddlewareResponseInit) {
    const headers = new Headers(init?.headers)
    headers.set('x-middleware-next', '1')

    handleMiddlewareField(init, headers)
    return new NextResponse(null, { ...init, headers })
  }
}

interface ResponseInit extends globalThis.ResponseInit {
  nextConfig?: {
    basePath?: string
    i18n?: I18NConfig
    trailingSlash?: boolean
  }
  url?: string
}

interface ModifiedRequest {
  /**
   * If this is set, the request headers will be overridden with this value.
   */
  headers?: Headers
}

interface MiddlewareResponseInit extends globalThis.ResponseInit {
  /**
   * These fields will override the request from clients.
   */
  request?: ModifiedRequest
}
