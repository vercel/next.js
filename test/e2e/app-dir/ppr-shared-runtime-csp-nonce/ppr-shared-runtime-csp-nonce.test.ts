import { nextTestSetup, type Playwright } from 'e2e-utils'
import { retry } from 'next-test-utils'
import { splitResponseWithPPRSentinel } from 'e2e-utils/ppr'
import cheerio from 'cheerio'
import type { Page } from 'playwright'

// The chunk-group bootstrap that `experimental.turbopackSharedRuntime` emits:
// a `[chunks, runtimeModuleIds]` JSON tuple in the `data-turbopack-bootstrap`
// attribute of the shared runtime's own `<script>`.
const BOOTSTRAP_ATTRIBUTE = 'data-turbopack-bootstrap'

function getNonce(csp: string | null): string {
  const match = csp?.match(/'nonce-([^']+)'/)
  if (!match) throw new Error(`Expected a nonce in the CSP header: ${csp}`)
  return match[1]
}

// Inline scripts that would seed the runtime queue, as the previous inline
// bootstrap `(globalThis["TURBOPACK"] || ...).push(...)` did.
function getInlineBootstrapScripts(html: string) {
  const $ = cheerio.load(html)
  return $('script:not([src])')
    .toArray()
    .filter((element) => $(element).html()!.includes('TURBOPACK'))
}

function getRuntimeScripts(html: string) {
  const $ = cheerio.load(html)
  return $(`script[${BOOTSTRAP_ATTRIBUTE}]`)
    .toArray()
    .map((element) => ({
      src: $(element).attr('src'),
      nonce: $(element).attr('nonce'),
      async: $(element).attr('async'),
      bootstrap: JSON.parse($(element).attr(BOOTSTRAP_ATTRIBUTE)!) as [
        Array<string | { path: string }>,
        Array<string | number>,
      ],
    }))
}

function expectBootstrapTuple(
  bootstrap: [Array<string | { path: string }>, Array<string | number>]
) {
  expect(Array.isArray(bootstrap)).toBe(true)
  expect(bootstrap).toHaveLength(2)
  const [chunks, moduleIds] = bootstrap
  expect(chunks.length).toBeGreaterThan(0)
  for (const chunk of chunks) {
    expect(typeof chunk === 'string' || typeof chunk.path === 'string').toBe(
      true
    )
  }
  expect(moduleIds.length).toBeGreaterThan(0)
  for (const id of moduleIds) {
    expect(['string', 'number']).toContain(typeof id)
  }
}

async function expectNoUnexpectedCspViolations(browser: Playwright) {
  if (global.browserName !== 'chrome') return

  const logs = await browser.log()
  const cspViolations = logs.filter(
    (log) =>
      log.message.includes('Content Security Policy') &&
      // React's `$RT` timing script in the static shell has no nonce
      // either. It doesn't affect hydration, so only the inline scripts
      // that matter are checked below.
      !log.message.includes('Executing inline script')
  )
  expect(cspViolations).toEqual([])
  const inlineViolations = logs.filter((log) =>
    log.message.includes('Executing inline script')
  )
  // At most the `$RT` script may be blocked.
  expect(inlineViolations.length).toBeLessThanOrEqual(1)
}

// The shared runtime (and thus the bootstrap) only exists in Turbopack
// production builds.
// @force-gate !dev && turbopack
describe('ppr-shared-runtime-csp-nonce', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  it('should carry the bootstrap on the runtime script in the static shell, not inline', async () => {
    let csp: string | null = null
    const [staticPart, dynamicPart] = await splitResponseWithPPRSentinel(
      async () => {
        const res = await next.fetch('/')
        csp = res.headers.get('content-security-policy')
        return res.body
      }
    )
    const nonce = getNonce(csp)
    // The fixture allows the Vercel toolbar that preview deployments inject.
    expect(csp).toContain(
      `script-src 'self' 'nonce-${nonce}' https://vercel.live;`
    )

    expect(dynamicPart).not.toBe('')
    expect(getInlineBootstrapScripts(staticPart)).toEqual([])
    expect(getInlineBootstrapScripts(dynamicPart)).toEqual([])
    expect(getRuntimeScripts(dynamicPart)).toEqual([])

    const runtimeScripts = getRuntimeScripts(staticPart)
    expect(runtimeScripts).toHaveLength(1)
    expect(runtimeScripts[0].src).toBeTruthy()
    expect(runtimeScripts[0].async).toBeDefined()
    // The static shell is prerendered before any request nonce exists, so no
    // root script in it has one. The runtime script gets the same nonce as
    // the other root scripts (the request nonce when rendered at request
    // time).
    const $static = cheerio.load(staticPart)
    const rootScriptNonces = $static(
      `script[src]:not([${BOOTSTRAP_ATTRIBUTE}])`
    )
      .toArray()
      .map((element) => $static(element).attr('nonce'))
    expect(rootScriptNonces.length).toBeGreaterThan(0)
    for (const rootScriptNonce of rootScriptNonces) {
      expect(runtimeScripts[0].nonce).toBe(rootScriptNonce)
    }
    expectBootstrapTuple(runtimeScripts[0].bootstrap)
    expect(
      (staticPart + dynamicPart).split(`${BOOTSTRAP_ATTRIBUTE}=`)
    ).toHaveLength(2)
  })

  it.each(['report-only', 'none'])(
    'should not emit an inline bootstrap with csp=%s',
    async (mode) => {
      const [staticPart, dynamicPart] = await splitResponseWithPPRSentinel(
        async () => {
          const res = await next.fetch(`/?csp=${mode}`)
          expect(res.headers.get('content-security-policy')).toBeNull()
          return res.body
        }
      )

      expect(getInlineBootstrapScripts(staticPart)).toEqual([])
      expect(getInlineBootstrapScripts(dynamicPart)).toEqual([])
      expect(getRuntimeScripts(staticPart)).toHaveLength(1)
    }
  )

  it('should hydrate under a nonce-based CSP without CSP violations for the bootstrap', async () => {
    const browser = await next.browser('/')

    await browser.waitForElementByCss('#counter[data-hydrated="true"]')
    await browser.elementByCss('#counter').click()
    await retry(async () => {
      expect(await browser.elementByCss('#counter').text()).toBe('1')
    })
    expect(await browser.elementByCss('#dynamic').text()).toBe('dynamic')

    await expectNoUnexpectedCspViolations(browser)
  })

  it.each(['before', 'after'])(
    'should hydrate when the runtime runs %s the entry chunks',
    async (order) => {
      const runtimeScripts = getRuntimeScripts(await next.render('/static'))
      expect(runtimeScripts).toHaveLength(1)
      const runtimePath = new URL(runtimeScripts[0].src!, 'http://n').pathname

      let release: () => void
      const released = new Promise<void>((resolve) => {
        release = resolve
      })
      let blocked = false
      let page: Page
      let browser: Playwright | undefined

      try {
        browser = await next.browser('/static', {
          waitUntil: 'commit',
          waitHydration: false,
          pushErrorAsConsoleLog: true,
          async beforePageLoad(value) {
            page = value
            // 'before': hold the entry chunks until the runtime has run.
            // 'after': hold the runtime until the entry chunks have queued
            // their registrations.
            await page.route('**/*.js*', async (route) => {
              const isRuntime =
                new URL(route.request().url()).pathname === runtimePath
              if (isRuntime === (order === 'after')) {
                blocked = true
                await released
              }
              await route.continue()
            })
          },
        })

        await retry(async () => {
          expect(blocked).toBe(true)
          if (order === 'before') {
            // The runtime replaced the queue with `{ push: registerChunk }`.
            expect(
              await page.evaluate(
                '!!self.TURBOPACK && !Array.isArray(self.TURBOPACK)'
              )
            ).toBe(true)
          } else {
            expect(
              await page.evaluate(
                'Array.isArray(self.TURBOPACK) && self.TURBOPACK.length > 0'
              )
            ).toBe(true)
          }
        })
        release()

        await browser.waitForElementByCss('#counter[data-hydrated="true"]')
        await browser.elementByCss('#counter').click()
        await retry(async () => {
          expect(await browser!.elementByCss('#counter').text()).toBe('1')
        })

        const pageErrors = (await browser.log()).filter(
          (log) => log.source === 'error'
        )
        expect(pageErrors).toEqual([])
      } finally {
        release()
        await browser?.close()
      }
    }
  )

  it('should carry the bootstrap on the runtime script for not-found', async () => {
    const res = await next.fetch('/missing?csp=none')
    expect(res.status).toBe(404)
    const html = await res.text()
    expect(getInlineBootstrapScripts(html)).toEqual([])
    const runtimeScripts = getRuntimeScripts(html)
    expect(runtimeScripts).toHaveLength(1)
    expectBootstrapTuple(runtimeScripts[0].bootstrap)
  })

  it('should carry the bootstrap on the runtime script in fully static pages', async () => {
    const html = await next.render('/static')
    expect(getInlineBootstrapScripts(html)).toEqual([])
    const runtimeScripts = getRuntimeScripts(html)
    expect(runtimeScripts).toHaveLength(1)
    expect(runtimeScripts[0].nonce).toBeUndefined()
    expectBootstrapTuple(runtimeScripts[0].bootstrap)

    const browser = await next.browser('/static')
    await browser.waitForElementByCss('#counter[data-hydrated="true"]')
    await browser.elementByCss('#counter').click()
    await retry(async () => {
      expect(await browser.elementByCss('#counter').text()).toBe('1')
    })
  })
})
