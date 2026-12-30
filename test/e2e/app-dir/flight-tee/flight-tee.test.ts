import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

const EXPECTED_LONG_TEXT =
  'flight-tee-é中文😀</script><script>globalThis.__teeInjected=1</script>'.repeat(
    60
  )

describe('experimental.flightTee', () => {
  const { next, isTurbopack, isNextStart, isNextDeploy } = nextTestSetup({
    files: __dirname,
    env: {
      TEST_FLIGHT_TEE_PROBE: '1',
    },
  })

  it('renders complex Flight payloads, streaming Suspense, and preload hints during SSR', async () => {
    const res = await next.fetch('/')
    expect(res.status).toBe(200)

    const html = await res.text()
    expect(html).toContain('Flight Tee Home')
    expect(html).toContain('streamed-via-tee')
    expect(html).toContain('https://example.com/flight-tee-preload.js')

    const $ = await next.render$('/')
    expect($('#nested').text()).toBe('42:alpha,beta:false')
    expect($('#date').text()).toBe('2026-12-18T00:00:00.000Z')
    expect($('#map').text()).toBe('a=1,b=2')
    expect($('#set').text()).toBe('rsc,tee')
    expect($('#bytes').text()).toBe('0,42,128,255')
    expect($('#long-text-len').text()).toBe(String(EXPECTED_LONG_TEXT.length))
    expect($('#long-text-head').text()).toBe(EXPECTED_LONG_TEXT.slice(0, 32))
    expect($('#deferred').text()).toBe('streamed-via-tee')
    expect($('#server-child').text()).toBe('from-server-component')
  })

  it('hydrates cleanly and executes client interactions and Server Actions without hydration errors', async () => {
    const browser = await next.browser('/')

    await retry(async () => {
      expect(await browser.elementByCss('#deferred').text()).toBe(
        'streamed-via-tee'
      )
    })

    expect(await browser.elementByCss('#nested').text()).toBe(
      '42:alpha,beta:false'
    )
    expect(await browser.elementByCss('#date').text()).toBe(
      '2026-12-18T00:00:00.000Z'
    )
    expect(await browser.elementByCss('#map').text()).toBe('a=1,b=2')
    expect(await browser.elementByCss('#set').text()).toBe('rsc,tee')
    expect(await browser.elementByCss('#bytes').text()).toBe('0,42,128,255')
    expect(await browser.eval('window.__teeInjected || null')).toBeNull()

    await browser.elementByCss('#counter').click()
    await retry(async () => {
      expect(await browser.elementByCss('#counter').text()).toBe('clicks:1')
    })

    await browser.elementByCss('#run-action').click()
    await retry(async () => {
      expect(await browser.elementByCss('#run-action').text()).toBe(
        'action:echo:hello'
      )
    })

    const logs = await browser.log()
    expect(logs.filter((log) => log.source === 'error')).toEqual([])
  })

  it('renders static routes and notFound recovery cleanly', async () => {
    const $static = await next.render$('/static')
    expect($static('#static-title').text()).toBe('Flight Tee Static')

    const directNotFoundRes = await next.fetch('/not-found-direct')
    expect(directNotFoundRes.status).toBe(404)
    expect(await directNotFoundRes.text()).toContain('Custom Not Found')

    const browser = await next.browser('/not-found-dynamic')
    await retry(async () => {
      expect(await browser.elementByCss('#custom-not-found').text()).toBe(
        'Custom Not Found'
      )
    })
  })

  it('serves RSC responses unchanged', async () => {
    const res = await next.fetch('/', { headers: { RSC: '1' } })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('text/x-component')
    const body = await res.text()
    expect(body).toContain('Flight Tee Home')
    expect(body).toContain('streamed-via-tee')
  })

  if (!isNextDeploy) {
    it('executes createTee and createFromTee on Turbopack and falls back on Webpack', async () => {
      const beforeRes = await next.fetch('/api/probe')
      expect(beforeRes.status).toBe(200)
      const before = await beforeRes.json()
      expect(before).not.toBeNull()

      const htmlRes = await next.fetch('/')
      expect(htmlRes.status).toBe(200)

      const afterRes = await next.fetch('/api/probe')
      expect(afterRes.status).toBe(200)
      const after = await afterRes.json()
      expect(after).not.toBeNull()

      const createTeeDelta = after.createTeeCalls - before.createTeeCalls
      const createFromTeeDelta =
        after.createFromTeeCalls - before.createFromTeeCalls

      // In production with Cache Components enabled, `/` has a static heading
      // and a dynamic Suspense hole, so it resumes a full-prelude PPR shell
      // where `canUseFlightTee` intentionally falls back to stream parsing.
      const isFullPreludePpr =
        isNextStart && process.env.__NEXT_CACHE_COMPONENTS === 'true'

      if (isTurbopack && !isFullPreludePpr) {
        expect(createTeeDelta).toBeGreaterThan(0)
        expect(createFromTeeDelta).toBeGreaterThan(0)
        expect(after.maxRowsByValue).toBeGreaterThan(0)
      } else {
        expect(createTeeDelta).toBe(0)
        expect(createFromTeeDelta).toBe(0)
      }
    })
  }
})
