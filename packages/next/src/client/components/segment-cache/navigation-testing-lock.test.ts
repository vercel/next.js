import { NEXT_INSTANT_TEST_COOKIE } from '../app-router-headers'

const mockRefreshOnInstantNavigationUnlock = jest.fn()

jest.mock('../use-action-queue', () => ({
  refreshOnInstantNavigationUnlock: () =>
    mockRefreshOnInstantNavigationUnlock(),
}))

type CookieKey = string
type StoredCookie = {
  name: string
  value: string
  domain: string | null
  path: string
}

/**
 * Minimal RFC 6265 cookie jar keyed by (name, domain, path) so host-only
 * cookies (`domain: null`) and Domain-scoped cookies (`domain: 'localhost'`)
 * are distinct entries, matching browser `document.cookie` semantics.
 */
function createCookieJar() {
  const entries = new Map<CookieKey, StoredCookie>()
  const keyOf = (name: string, domain: string | null, path: string) =>
    `${name}\0${domain ?? ''}\0${path}`

  return {
    set(cookie: StoredCookie) {
      entries.set(keyOf(cookie.name, cookie.domain, cookie.path), cookie)
    },
    delete(name: string, domain: string | null, path: string) {
      entries.delete(keyOf(name, domain, path))
    },
    applyDocumentCookie(raw: string) {
      const parts = raw.split(';').map((part) => part.trim())
      const [nameVal, ...attrs] = parts
      const eq = nameVal.indexOf('=')
      const name = nameVal.slice(0, eq)
      const value = nameVal.slice(eq + 1)

      let domain: string | null = null
      let path = '/'
      let maxAge: number | undefined

      for (const attr of attrs) {
        const [k, v] = attr.split('=')
        const lower = k.toLowerCase()
        if (lower === 'domain' && v) {
          domain = v
        } else if (lower === 'path' && v) {
          path = v
        } else if (lower === 'max-age' && v !== undefined) {
          maxAge = Number(v)
        }
      }

      if (maxAge !== undefined && maxAge <= 0) {
        this.delete(name, domain, path)
      } else {
        this.set({ name, value, domain, path })
      }
    },
    getDocumentCookie(): string {
      return Array.from(entries.values())
        .map((c) => `${c.name}=${c.value}`)
        .join('; ')
    },
    getAll(name: string): StoredCookie[] {
      return Array.from(entries.values()).filter((c) => c.name === name)
    },
  }
}

describe('navigation-testing-lock Domain/Path cookie cleanup', () => {
  const originalSelfDescriptor = Object.getOwnPropertyDescriptor(
    globalThis,
    'self'
  )
  const originalWindowDescriptor = Object.getOwnPropertyDescriptor(
    globalThis,
    'window'
  )
  const originalDocumentDescriptor = Object.getOwnPropertyDescriptor(
    globalThis,
    'document'
  )
  const originalCookieStoreDescriptor = Object.getOwnPropertyDescriptor(
    globalThis,
    'cookieStore'
  )

  function restoreGlobal(
    key: string,
    descriptor: PropertyDescriptor | undefined
  ) {
    if (descriptor) {
      Object.defineProperty(globalThis, key, descriptor)
    } else {
      delete (globalThis as Record<string, unknown>)[key]
    }
  }

  afterEach(() => {
    jest.resetModules()
    mockRefreshOnInstantNavigationUnlock.mockReset()
    restoreGlobal('self', originalSelfDescriptor)
    restoreGlobal('window', originalWindowDescriptor)
    restoreGlobal('document', originalDocumentDescriptor)
    restoreGlobal('cookieStore', originalCookieStoreDescriptor)
  })

  function installBrowserGlobals(jar: ReturnType<typeof createCookieJar>) {
    let changeListener:
      | ((event: {
          changed: Array<{ name: string; value?: string }>
          deleted: Array<{ name: string }>
        }) => void)
      | undefined
    const pendingGets: Array<{
      resolve: (cookie: StoredCookie | null) => void
    }> = []

    const reload = jest.fn()
    const fakeWindow = {
      fetch: jest.fn(),
      addEventListener: jest.fn(),
      removeEventListener: jest.fn(),
      location: { href: 'http://localhost:3000/target-page', reload },
      __next_instant_test: true,
    }
    const fakeDocument: Record<string, unknown> = {
      documentElement: {
        dataset: {},
        removeAttribute: jest.fn(),
      },
    }
    Object.defineProperty(fakeDocument, 'cookie', {
      get: () => jar.getDocumentCookie(),
      set: (raw: string) => jar.applyDocumentCookie(raw),
    })

    const fakeCookieStore = {
      get: jest.fn(
        () =>
          new Promise<StoredCookie | null>((resolve) => {
            pendingGets.push({ resolve })
          })
      ),
      addEventListener: jest.fn(
        (
          event: string,
          cb: (e: {
            changed: Array<{ name: string; value?: string }>
            deleted: Array<{ name: string }>
          }) => void
        ) => {
          if (event === 'change') {
            changeListener = cb
          }
        }
      ),
    }

    Object.defineProperty(globalThis, 'self', {
      configurable: true,
      writable: true,
      value: fakeWindow,
    })
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      writable: true,
      value: fakeWindow,
    })
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      writable: true,
      value: fakeDocument,
    })
    Object.defineProperty(globalThis, 'cookieStore', {
      configurable: true,
      writable: true,
      value: fakeCookieStore,
    })

    return {
      pendingGets,
      reload,
      emitDeleted(name: string) {
        // W3C CookieChangeEvent.deleted entries may omit domain/path.
        changeListener?.({ changed: [], deleted: [{ name }] })
      },
    }
  }

  it.each([
    { label: 'Domain-scoped root cookie', domain: 'localhost', path: '/' },
    {
      label: 'Domain- and non-root Path-scoped cookie',
      domain: 'app.example.com',
      path: '/sub',
    },
    { label: 'host-only cookie', domain: null, path: '/' },
  ])(
    'clears resurrected $label before refreshing on unlock',
    async ({ domain, path }) => {
      const jar = createCookieJar()
      const initialCookie: StoredCookie = {
        name: NEXT_INSTANT_TEST_COOKIE,
        value: JSON.stringify([0, 'p1']),
        domain,
        path,
      }
      jar.set(initialCookie)

      const env = installBrowserGlobals(jar)

      const { startListeningForInstantNavigationCookie, isNavigationLocked } =
        await import('./navigation-testing-lock')

      // Bootstrap on an instant-locked MPA load queues two cookieStore.get
      // calls: [0] the already-cleared check, [1] writeCookieValue().
      startListeningForInstantNavigationCookie()
      expect(isNavigationLocked()).toBe(true)
      expect(env.pendingGets).toHaveLength(2)

      // External actor deletes the cookie before the change event fires,
      // while the in-flight cookieStore.get calls still resolve with the
      // pre-deletion entry.
      jar.delete(NEXT_INSTANT_TEST_COOKIE, domain, path)
      expect(jar.getAll(NEXT_INSTANT_TEST_COOKIE)).toEqual([])

      env.pendingGets[0].resolve(initialCookie)
      env.pendingGets[1].resolve(initialCookie)
      await Promise.resolve()

      // writeCookieValue() ran before the deleted event tore down lockState,
      // resurrecting the cookie with the original Domain/Path attributes.
      const resurrected = jar.getAll(NEXT_INSTANT_TEST_COOKIE)
      expect(resurrected).toHaveLength(1)
      expect(resurrected[0]).toMatchObject({ domain, path })

      // Record cookie state at the exact moment unlock triggers refresh/reload.
      let cookiesAtUnlock: StoredCookie[] | undefined
      mockRefreshOnInstantNavigationUnlock.mockImplementation(() => {
        cookiesAtUnlock = jar.getAll(NEXT_INSTANT_TEST_COOKIE)
      })

      env.emitDeleted(NEXT_INSTANT_TEST_COOKIE)

      expect(isNavigationLocked()).toBe(false)
      expect(mockRefreshOnInstantNavigationUnlock).toHaveBeenCalledTimes(1)
      expect(cookiesAtUnlock).toEqual([])
      expect(jar.getAll(NEXT_INSTANT_TEST_COOKIE)).toEqual([])
      expect(env.reload).not.toHaveBeenCalled()
    }
  )
})
