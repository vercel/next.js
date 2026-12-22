import { stringifyCookie } from '../../web/spec-extension/cookies'
import type { I18NConfig } from '../../config-shared'
import { NextURL } from '../next-url'
import { NEXT_RESPONSE_BUFFERED_BODY, validateURL } from '../utils'
import { ReflectAdapter } from './adapters/reflect'

import { ResponseCookies } from './cookies'

const INTERNALS = Symbol('internal response')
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

// If Set-Cookie was added directly after construction, it wasn't part of the
// original cookie jar. Start empty but still write mutations to the live headers.
function emptyResponseCookies(headers: Headers): ResponseCookies {
  if (!headers.has('set-cookie')) return new ResponseCookies(headers)

  const view: Pick<Headers, 'getSetCookie' | 'append' | 'delete'> = {
    getSetCookie: () => [],
    append: (name, value) => headers.append(name, value),
    delete: (name) => headers.delete(name),
  }
  return new ResponseCookies(view as Headers)
}

/**
 * This class extends the [Web `Response` API](https://developer.mozilla.org/docs/Web/API/Response) with additional convenience methods.
 *
 * Read more: [Next.js Docs: `NextResponse`](https://nextjs.org/docs/app/api-reference/functions/next-response)
 */
export class NextResponse<Body = unknown> extends Response {
  [INTERNALS]: {
    cookies: ResponseCookies | undefined
    initialCookies: ResponseCookies | undefined
    init: ResponseInit
    url?: NextURL
    body?: Body
  };
  /** @internal */
  [NEXT_RESPONSE_BUFFERED_BODY]?: Response['body']

  constructor(body?: BodyInit | null, init: ResponseInit = {}) {
    super(body, init)

    if (typeof body === 'string') {
      // Remember the stream, not a second copy of its contents. A clone or
      // an overridden body getter can expose a different stream at send time.
      this[NEXT_RESPONSE_BUFFERED_BODY] = super.body
    }

    const headers = this.headers
    const host = init.url ? headers.get('host') : null
    this[INTERNALS] = {
      cookies: undefined,
      // Preserve construction-time parsing (including validation) when present.
      initialCookies: headers.has('set-cookie')
        ? new ResponseCookies(headers)
        : undefined,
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

  public get cookies() {
    const internals = this[INTERNALS]
    let cookiesProxy = internals.cookies
    if (cookiesProxy === undefined) {
      const headers = this.headers
      const init = internals.init
      const cookies = internals.initialCookies ?? emptyResponseCookies(headers)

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
    if (init !== undefined) {
      // Fetch converts the dictionary exactly once, before calling toJSON.
      // Spreading init would also evaluate unrelated getters.
      const response = Response.json(body, init)
      const stream = response.body
      const result = new NextResponse<JsonBody>(stream, response)
      result[NEXT_RESPONSE_BUFFERED_BODY] = stream
      return result
    }

    const serialized = JSON.stringify(body)
    if (serialized === undefined) {
      throw new TypeError('Value is not JSON serializable')
    }
    return new NextResponse<JsonBody>(serialized, {
      headers: { 'content-type': 'application/json' },
    })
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
