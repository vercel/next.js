import { nextTestSetup } from 'e2e-utils'
import { gate, retry } from 'next-test-utils'
import type { Playwright } from 'next-webdriver'

/**
 * Runs in the browser before any page script. Records the module factories of
 * every chunk registration pushed to the Turbopack chunk loading global, as
 * delivered by the server, before the runtime skips factories it already has.
 *
 * Chunks register with `(globalThis.TURBOPACK || (globalThis.TURBOPACK = [])).push(registration)`.
 * The runtime later replaces the global with `{ push: registerChunk }` and
 * registers the queued array itself, so wrapping `push` on every value assigned
 * to the global records each registration exactly once.
 */
function captureChunkRegistrations() {
  type Registration = { chunk: string; factories: string[] }
  const registrations: Registration[] = []
  Reflect.set(globalThis, '__acgRegistrations', registrations)

  const record = (registration: unknown) => {
    // Inlined entry-only registrations are a bare params object without
    // factories.
    if (!Array.isArray(registration)) return
    const factories: string[] = []
    const collect = (items: unknown[], start: number) => {
      for (let i = start; i < items.length; i++) {
        const item = items[i]
        if (typeof item === 'function') {
          factories.push(item.toString())
        } else if (Array.isArray(item)) {
          // Strict factories are prepended as a nested array.
          collect(item, 0)
        }
      }
    }
    collect(registration, 1)
    // A chunk path in production, the current `<script>` element in development.
    const chunk: unknown = registration[0]
    registrations.push({
      chunk:
        typeof chunk === 'string'
          ? chunk
          : chunk instanceof HTMLScriptElement
            ? chunk.src
            : String(chunk),
      factories,
    })
  }

  const wrap = (value: unknown) => {
    if (typeof value !== 'object' || value === null) return value
    const push: unknown = Reflect.get(value, 'push')
    if (typeof push === 'function') {
      Reflect.set(value, 'push', function (this: unknown, ...items: unknown[]) {
        items.forEach(record)
        return push.apply(this, items)
      })
    }
    return value
  }

  let current: unknown
  Object.defineProperty(globalThis, 'TURBOPACK', {
    configurable: true,
    get: () => current,
    set: (value) => {
      current = wrap(value)
    },
  })
}

/**
 * For each marker, the chunk registrations whose module factories contain it.
 * Every tracked module of the fixture exports a unique `acg:<name>` string.
 */
async function chunksByMarker(
  browser: Playwright,
  markers: string[]
): Promise<Record<string, string[]>> {
  return browser.eval((markers: string[]) => {
    const registrations: { chunk: string; factories: string[] }[] =
      Reflect.get(globalThis, '__acgRegistrations') ?? []
    const result: Record<string, string[]> = {}
    for (const marker of markers) {
      // Match the string literal, not other occurrences of the name.
      const literals = [`'${marker}'`, `"${marker}"`]
      result[marker] = registrations
        .filter(({ factories }) =>
          factories.some((source) =>
            literals.some((literal) => source.includes(literal))
          )
        )
        .map(({ chunk }) => chunk)
    }
    return result
  }, markers)
}

describe('available-chunk-groups', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  async function openPage(pathname: string) {
    return next.browser(pathname, {
      // Also report uncaught exceptions through `browser.log()`.
      pushErrorAsConsoleLog: true,
      beforePageLoad: async (page) => {
        await page.addInitScript(captureChunkRegistrations)
      },
    })
  }

  /**
   * Asserts in how many chunks each tracked module of the page was delivered.
   * The tracked modules are shared along one availability chain (layout → page
   * → dynamic import → nested dynamic import), so more than one chunk means
   * that a chunk group re-shipped a module a parent chunk group already loaded.
   * No chunk means the capture missed the module, which must not pass either.
   */
  async function expectTrackedModuleChunkCounts(
    browser: Playwright,
    expectedCounts: Record<string, number>
  ) {
    // The duplicate check reads the Turbopack chunk format.
    if (!(await gate((c) => c.turbopack))) return

    const chunks = await chunksByMarker(browser, Object.keys(expectedCounts))
    // Compare the chunk lists rather than their lengths, so a failure shows
    // which chunks delivered the module.
    expect(chunks).toEqual(
      Object.fromEntries(
        Object.entries(expectedCounts).map(([marker, count]) => [
          marker,
          Array.from({ length: count }, () => expect.any(String)),
        ])
      )
    )
  }

  async function expectEachTrackedModuleOnce(
    browser: Playwright,
    markers: string[]
  ) {
    await expectTrackedModuleChunkCounts(
      browser,
      Object.fromEntries(markers.map((marker) => [marker, 1]))
    )
  }

  /**
   * No errors in the browser, including uncaught exceptions such as a missing
   * module factory or a failed chunk load.
   */
  async function expectNoBrowserErrors(browser: Playwright) {
    const logs = await browser.log()
    expect(logs.filter(({ source }) => source === 'error')).toEqual([])
  }

  it('skips modules of parent chunk groups in nested dynamic imports on the client', async () => {
    const $ = await next.render$('/client-dynamic')
    expect($('#page-values').text()).toBe('acg:layout-shared,acg:page-shared')

    const browser = await openPage('/client-dynamic')
    await retry(async () => {
      expect(await browser.elementByCss('#async-b-values').text()).toBe(
        'acg:layout-shared,acg:page-shared,acg:async-shared,acg:async-b'
      )
    })
    expect(await browser.elementByCss('#async-a-values').text()).toBe(
      'acg:page-shared,acg:async-shared,acg:async-a'
    )

    await expectTrackedModuleChunkCounts(browser, {
      'acg:layout-shared': 1,
      'acg:page-shared': 1,
      // `next dev` disables nested async chunking by default
      // (`experimental.turbopackClientSideNestedAsyncChunking`) to compile
      // faster: a nested dynamic import only skips the modules of the page,
      // not those of the dynamic import that loads it. So `async-b` ships
      // `async-shared` again in dev.
      'acg:async-shared': (await gate((c) => c.dev)) ? 2 : 1,
      'acg:async-a': 1,
      'acg:async-b': 1,
    })
    await expectNoBrowserErrors(browser)
  })

  it('does not load layout modules again in page client references', async () => {
    const $ = await next.render$('/client-references')
    expect($('#layout-values').text()).toBe('acg:layout-shared')
    expect($('#segment-layout-values').text()).toBe(
      'acg:layout-shared,acg:segment-layout-shared'
    )
    expect($('#page-values').text()).toBe(
      'acg:layout-shared,acg:segment-layout-shared,acg:ref-own'
    )

    const browser = await openPage('/client-references')
    await retry(async () => {
      expect(await browser.elementByCss('#hydrated').text()).toBe('yes')
    })

    await expectEachTrackedModuleOnce(browser, [
      'acg:layout-shared',
      'acg:segment-layout-shared',
      'acg:ref-own',
    ])
    await expectNoBrowserErrors(browser)
  })

  it('renders next/dynamic during SSR and does not load its modules again on the client', async () => {
    const $ = await next.render$('/ssr-dynamic')
    expect($('#page-values').text()).toBe('acg:ssr-shared')
    expect($('#ssr-dynamic-values').text()).toBe(
      'acg:layout-shared,acg:ssr-shared,acg:ssr-dynamic-component'
    )

    const browser = await openPage('/ssr-dynamic')
    await retry(async () => {
      expect(await browser.elementByCss('#ssr-dynamic-hydrated').text()).toBe(
        'yes'
      )
    })
    expect(await browser.elementByCss('#ssr-dynamic-values').text()).toBe(
      'acg:layout-shared,acg:ssr-shared,acg:ssr-dynamic-component'
    )

    await expectEachTrackedModuleOnce(browser, [
      'acg:layout-shared',
      'acg:ssr-shared',
      'acg:ssr-dynamic-component',
    ])
    await expectNoBrowserErrors(browser)
  })

  it('renders a dynamic import of a server component that shares modules with the page', async () => {
    const $ = await next.render$('/server-dynamic')
    expect($('#page-values').text()).toBe('acg:server-shared')
    expect($('#server-async-values').text()).toBe(
      'acg:server-shared,acg:server-async'
    )

    const browser = await openPage('/server-dynamic')
    expect(await browser.elementByCss('#server-async-values').text()).toBe(
      'acg:server-shared,acg:server-async'
    )
    await expectNoBrowserErrors(browser)
  })

  it('does not load _app and page modules again in a dynamic import of a Pages Router page', async () => {
    const $ = await next.render$('/pages-dynamic')
    expect($('#app-values').text()).toBe('acg:pages-app-shared')
    expect($('#page-values').text()).toBe(
      'acg:pages-app-shared,acg:pages-page-shared'
    )

    const browser = await openPage('/pages-dynamic')
    await retry(async () => {
      expect(await browser.elementByCss('#async-values').text()).toBe(
        'acg:pages-app-shared,acg:pages-page-shared,acg:pages-async'
      )
    })

    await expectEachTrackedModuleOnce(browser, [
      'acg:pages-app-shared',
      'acg:pages-page-shared',
      'acg:pages-async',
    ])
    await expectNoBrowserErrors(browser)
  })
})
