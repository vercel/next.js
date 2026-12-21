import { load } from 'cheerio'
import { nextTestSetup } from 'e2e-utils'
import { gate, retry } from 'next-test-utils'

const BOOTSTRAP_ATTRIBUTE = 'data-turbopack-bootstrap'

type Bootstrap = [Array<string | { path: string }>, Array<string | number>]

function getBootstrap(html: string) {
  const $ = load(html)
  const runtimeScripts = $(`script[${BOOTSTRAP_ATTRIBUTE}]`)
  // Inline scripts that seed the runtime queue, as the previous inline
  // bootstrap `(globalThis["TURBOPACK"] || ...).push(...)` did.
  const inlineBootstrapScripts = $('script:not([src])')
    .toArray()
    .filter((element) => $(element).html()!.includes('TURBOPACK'))
  return {
    runtimeScripts: runtimeScripts.toArray().map((element) => ({
      src: $(element).attr('src'),
      async: $(element).attr('async'),
      defer: $(element).attr('defer'),
      bootstrap: JSON.parse($(element).attr(BOOTSTRAP_ATTRIBUTE)!) as Bootstrap,
    })),
    inlineBootstrapScripts,
    attributeCount: html.split(`${BOOTSTRAP_ATTRIBUTE}=`).length - 1,
  }
}

function getChunkPath(chunk: string | { path: string }) {
  return typeof chunk === 'string' ? chunk : chunk.path
}

function expectBootstrapTuple(bootstrap: Bootstrap) {
  expect(Array.isArray(bootstrap)).toBe(true)
  expect(bootstrap).toHaveLength(2)
  const [chunks, moduleIds] = bootstrap
  expect(chunks.length).toBeGreaterThan(0)
  expect(moduleIds.length).toBeGreaterThan(0)
  const chunkPaths = chunks.map(getChunkPath)
  expect(new Set(chunkPaths).size).toBe(chunkPaths.length)
  expect(new Set(moduleIds).size).toBe(moduleIds.length)
  for (const id of moduleIds) {
    expect(['string', 'number']).toContain(typeof id)
  }
}

// The Turbopack shared runtime (on by default) is the only build that has a
// chunk-group bootstrap: Turbopack production builds.
describe('turbopack-bootstrap-attribute', () => {
  const { next, isNextDeploy } = nextTestSetup({
    files: __dirname,
  })

  it.each([
    ['/', 'pages router'],
    ['/dynamic', 'app router dynamic page'],
  ])(
    'carries the bootstrap on the runtime script for %s (%s)',
    async (pathname) => {
      const html = await next.render(pathname)
      const { runtimeScripts, inlineBootstrapScripts, attributeCount } =
        getBootstrap(html)

      if (await gate((c) => !c.dev && c.turbopack)) {
        expect(inlineBootstrapScripts).toEqual([])
        expect(runtimeScripts).toHaveLength(1)
        expect(attributeCount).toBe(1)
        expect(runtimeScripts[0].src).toBeTruthy()
        // The App Router hoists the runtime as an async script; the Pages
        // Router renders its scripts with `defer`.
        if (pathname === '/') {
          expect(runtimeScripts[0].defer).toBeDefined()
        } else {
          expect(runtimeScripts[0].async).toBeDefined()
        }
        expectBootstrapTuple(runtimeScripts[0].bootstrap)
      } else {
        expect(runtimeScripts).toEqual([])
        expect(attributeCount).toBe(0)
      }
    }
  )

  // The build manifest isn't readable from a deployment.
  if (!isNextDeploy) {
    it('merges the /_app and page bootstraps in order for the pages router', async () => {
      if (!(await gate((c) => !c.dev && c.turbopack))) return

      const manifest = JSON.parse(
        await next.readFile('.next/build-manifest.json')
      )
      const params: Record<string, Bootstrap> =
        manifest.pagesChunkGroupBootstrapParams
      const app = params['/_app']
      const page = params['/']
      expectBootstrapTuple(app)
      expectBootstrapTuple(page)

      const dedupe = <T>(values: T[]) => [...new Set(values)]
      const { runtimeScripts } = getBootstrap(await next.render('/'))
      const [chunks, moduleIds] = runtimeScripts[0].bootstrap
      expect(chunks.map(getChunkPath)).toEqual(
        dedupe([...app[0], ...page[0]].map(getChunkPath))
      )
      expect(moduleIds).toEqual(dedupe([...app[1], ...page[1]]))
    })
  }

  it.each(['/', '/dynamic'])('hydrates %s', async (pathname) => {
    const browser = await next.browser(pathname, {
      pushErrorAsConsoleLog: true,
    })

    if (pathname === '/') {
      expect(await browser.elementByCss('#app-wrapper #pages').text()).toBe(
        'pages router'
      )
    } else {
      await retry(async () => {
        expect(await browser.elementByCss('#dynamic').text()).toBe('dynamic')
      })
    }

    await browser.waitForElementByCss('#counter[data-hydrated="true"]')
    // The client's `useId` matches the server's, so the runtime script the
    // server renders next to the app tree didn't shift the tree shape.
    expect(
      await browser.elementByCss('#counter').getAttribute('data-client-id')
    ).toBe(
      await browser.elementByCss('#counter').getAttribute('data-server-id')
    )
    await browser.elementByCss('#counter').click()
    await retry(async () => {
      expect(await browser.elementByCss('#counter').text()).toBe('1')
    })

    const pageErrors = (await browser.log()).filter(
      (log) => log.source === 'error'
    )
    expect(pageErrors).toEqual([])
  })

  // A pages router route loaded by a client navigation isn't bootstrapped by
  // the document: the route loader pushes its `[chunks, runtimeModuleIds]`
  // tuple onto the chunk-loading global. (`createRouterAct` only intercepts
  // app router requests, so a plain `next/link` navigation is used.)
  it('hydrates a pages router route loaded by client navigation', async () => {
    const browser = await next.browser('/', { pushErrorAsConsoleLog: true })
    await browser.waitForElementByCss('#counter[data-hydrated="true"]')
    await browser.eval('window.__beforeNavigation = true')

    if (await gate((c) => !c.dev && c.turbopack)) {
      const bootstrap: unknown = await browser.eval(
        'self.__TURBOPACK_PAGE_BOOTSTRAP["/other"]'
      )
      expectBootstrapTuple(bootstrap as Bootstrap)
    }

    await browser.elementByCss('#to-other').click()
    expect(await browser.waitForElementByCss('#other').text()).toBe(
      'other pages router page'
    )
    await browser.waitForElementByCss('#counter[data-hydrated="true"]')
    await browser.elementByCss('#counter').click()
    await retry(async () => {
      expect(await browser.elementByCss('#counter').text()).toBe('1')
    })
    // Still the same document: the navigation didn't fall back to a reload.
    expect(await browser.eval('window.__beforeNavigation')).toBe(true)

    const pageErrors = (await browser.log()).filter(
      (log) => log.source === 'error'
    )
    expect(pageErrors).toEqual([])
  })
})
