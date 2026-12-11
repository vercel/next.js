import { nextTestSetup } from 'e2e-utils'
import { createServer } from 'http'
import type { AddressInfo } from 'net'
import type { Page } from 'playwright'
import {
  retry,
  toggleDevToolsIndicatorPopover,
  waitForNoRedbox,
} from 'next-test-utils'
import { REQUEST_INSIGHT_REQUEST_SPAN_TYPE } from 'next/dist/shared/lib/request-insights'

type RequestInsight = {
  requestId: string
  parentRequestId?: string
  kind: 'request' | 'instant-insights'
  source:
    | 'page'
    | 'app-route'
    | 'pages-api'
    | 'image'
    | 'asset'
    | 'proxy'
    | 'unknown'
  proxyStatus?: 'matched' | 'bypassed'
  htmlRequestId: string
  route: string
  url?: string
  startTime: number
  durationMs?: number
  completedAt?: number
  status: 'ok'
  spans: Array<{
    name?: string
    traceId?: string
    spanId?: string
    parentSpanId?: string
    startTime?: number
    durationMs?: number
    status?: 'ok' | 'error'
    attributes?: Record<string, string | number | boolean>
    events?: Array<{
      name: string
      attributes?: Record<string, string | number | boolean>
    }>
    links?: Array<{
      traceId: string
      spanId: string
      attributes?: Record<string, string | number | boolean>
    }>
  }>
  fetches: Array<{
    parentSpanId?: string
    startTime?: number
    durationMs: number
    statusCode: number
    cacheStatus: string
    cacheReason?: string
    method: string
    url: string
  }>
}

describe('request insights', () => {
  const { next, isTurbopack } = nextTestSetup({
    files: __dirname,
  })

  // Request Insights receives React timings only over Turbopack's HMR socket.
  // @force-gate turbopack
  it('expands React timings separately and preserves span inspection', async () => {
    const editorRequests: URL[] = []
    let mappingRequests = 0
    const browser = await next.browser('/', {
      async beforePageLoad(page) {
        await page.route('**/__nextjs_launch-editor**', async (route) => {
          editorRequests.push(new URL(route.request().url()))
          await route.fulfill({ status: 204 })
        })
        page.on('request', (request) => {
          if (request.url().includes('/__nextjs_original-stack-frames'))
            mappingRequests++
        })
      },
    })
    await openRequestInsightsPanel(browser)
    const group = browser
      .locator('nextjs-portal .request-insights-react-toggle')
      .first()
    const intervals = browser.locator(
      'nextjs-portal [data-react-kind="component"]'
    )
    await retry(async () => {
      expect(await group.getAttribute('aria-expanded')).toBe('false')
    })
    expect(await intervals.count()).toBe(0)
    const mainRows = await browser
      .locator('nextjs-portal .request-insights-span-row')
      .count()
    await group.click()
    await retry(async () => {
      expect(await intervals.count()).toBeGreaterThan(0)
    })
    const greeting = browser.locator(
      'nextjs-portal [data-react-kind="component"]:has-text("render Greeting")'
    )
    expect(mappingRequests).toBe(0)
    await greeting.locator('[data-react-source-link]').click()
    await retry(async () => {
      expect(editorRequests).toHaveLength(1)
    })
    expect(editorRequests[0].searchParams.get('file')).toMatch(
      /app\/page\.tsx$/
    )
    expect(editorRequests[0].searchParams.get('line1')).toBe('6')
    expect(
      Number(editorRequests[0].searchParams.get('column1'))
    ).toBeGreaterThan(0)
    await greeting.click({ button: 'right' })
    await browser
      .locator('nextjs-portal .request-insights-context-menu')
      .getByText('Open render location', { exact: true })
      .click()
    await retry(async () => {
      expect(editorRequests).toHaveLength(2)
    })
    expect(editorRequests[1].search).toBe(editorRequests[0].search)
    await browser
      .locator(
        'nextjs-portal .request-insights-react-pass .request-insights-trace-rows'
      )
      .focus()
    await browser.keydown('Enter')
    await retry(async () => {
      expect(editorRequests).toHaveLength(3)
    })
    expect(editorRequests[2].search).toBe(editorRequests[0].search)
    const interval = intervals.first()
    const spanId = await interval.getAttribute('data-trace-item-id')
    await interval.hover()
    await retry(async () => {
      expect(
        await browser
          .locator('nextjs-portal .request-insights-trace-tooltip')
          .isVisible()
      ).toBe(true)
    })
    await interval.click({ button: 'right' })
    const menu = browser.locator('nextjs-portal .request-insights-context-menu')
    await retry(async () => {
      expect(await menu.innerText()).toContain('Copy span ID')
      expect(await menu.innerText()).toContain('Copy agent prompt')
      expect(await menu.innerText()).toContain(spanId!.split(':')[1])
    })
    await browser
      .locator('nextjs-portal .request-insights-context-backdrop')
      .click({ position: { x: 10, y: 10 } })
    await retry(async () => {
      expect(await menu.count()).toBe(0)
    })
    await group.click()
    await retry(async () => {
      expect(await intervals.count()).toBe(0)
      expect(
        await browser
          .locator('nextjs-portal .request-insights-span-row')
          .count()
      ).toBe(mainRows)
    })
  })

  // Request Insights receives React timings only over Turbopack's HMR socket.
  // @force-gate turbopack
  it('keeps cached React intervals without counting them as new executions', async () => {
    const browser = await next.browser('/cached-timings')
    const generation = await browser.elementByCss('#cached-generation').text()
    expect(generation).not.toBe('')
    let before: { requests: RequestInsight[] }
    await retry(async () => {
      before = await next
        .fetch('/_next/development/request-insights')
        .then((response) => response.json())
      const coldRequest = before.requests.find(
        (request: RequestInsight) =>
          request.kind !== 'instant-insights' &&
          request.route === '/cached-timings'
      ) as RequestInsight | undefined
      expect(coldRequest).toBeDefined()
      expect(coldRequest!.spans).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            attributes: expect.objectContaining({
              'next.span_type': 'ReactServerComponents.component',
              'next.span_name': 'render CachedTree',
              'next.rsc.environment': 'Server',
            }),
          }),
        ])
      )
      expect(
        coldRequest!.spans.filter(
          (span) => span.name === 'ReactServerComponents.incomplete'
        )
      ).toEqual([])
    })
    const existing = new Set(
      before!.requests.map((request: RequestInsight) => request.requestId)
    )
    await browser.refresh()
    expect(await browser.elementByCss('#cached-generation').text()).toBe(
      generation
    )

    await retry(async () => {
      const snapshot = await next
        .fetch('/_next/development/request-insights')
        .then((response) => response.json())
      const request = snapshot.requests.find(
        (request: RequestInsight) =>
          !existing.has(request.requestId) &&
          request.kind !== 'instant-insights' &&
          request.route === '/cached-timings'
      ) as RequestInsight | undefined
      expect(request).toBeDefined()
      expect(request!.spans).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            attributes: expect.objectContaining({
              'next.span_type': 'ReactServerComponents.component',
              'next.span_name': 'render CachedLeaf',
              'next.rsc.environment': 'Cache',
            }),
          }),
        ])
      )
      expect(
        request!.spans.some(
          (span) => span.name === 'ReactServerComponents.incomplete'
        )
      ).toBe(false)
    })
  })

  // Request Insights receives React timings only over Turbopack's HMR socket.
  // @force-gate turbopack
  it('records browser-decoded React timings for initial loads, navigation and action responses', async () => {
    type BrowserRequest = {
      requestId: string
      htmlRequestId: string
      method: string
    }
    let navigation: BrowserRequest | undefined
    let action: BrowserRequest | undefined
    const browser = await next.browser('/decoder-observations', {
      beforePageLoad(page) {
        page.on('request', (request) => {
          if (
            new URL(request.url()).pathname !==
            '/decoder-observations/destination'
          ) {
            return
          }
          const headers = request.headers()
          const identity = {
            requestId: headers['x-nextjs-request-id'],
            htmlRequestId: headers['x-nextjs-html-request-id'],
            method: request.method(),
          }
          if (request.method() === 'POST' && headers['next-action']) {
            action = identity
          } else if (
            request.method() === 'GET' &&
            headers.rsc === '1' &&
            headers['next-router-prefetch'] !== '1'
          ) {
            navigation = identity
          }
        })
      },
    })

    async function readSnapshot() {
      return (await next
        .fetch('/_next/development/request-insights')
        .then((response) => response.json())) as {
        requests: RequestInsight[]
      }
    }

    async function existingRequestIds() {
      return new Set(
        (await readSnapshot()).requests.map((request) => request.requestId)
      )
    }

    async function expectDecodedTimings(
      identity: BrowserRequest,
      existing: Set<string>
    ) {
      expect(identity.requestId).toBeTruthy()
      expect(identity.htmlRequestId).toBeTruthy()
      await retry(async () => {
        const snapshot = await readSnapshot()
        const matches = snapshot.requests.filter(
          (entry) =>
            !existing.has(entry.requestId) &&
            entry.kind !== 'instant-insights' &&
            entry.route === '/decoder-observations/destination' &&
            entry.htmlRequestId === identity.htmlRequestId &&
            entry.spans.some(
              (span) =>
                span.attributes?.['next.span_type'] ===
                  REQUEST_INSIGHT_REQUEST_SPAN_TYPE &&
                span.attributes?.['http.method'] === identity.method
            ) &&
            entry.spans.some(
              (span) =>
                span.attributes?.['next.span_name'] ===
                'render DecoderObservedContent'
            )
        )
        expect(matches).toHaveLength(1)
        const request = matches[0]
        expect(request.requestId).not.toBe(identity.requestId)
        expect(request).toMatchObject({
          htmlRequestId: identity.htmlRequestId,
          route: '/decoder-observations/destination',
          source: 'page',
        })
        const parent = request.spans.find(
          (span) =>
            span.attributes?.['next.span_type'] ===
            REQUEST_INSIGHT_REQUEST_SPAN_TYPE
        )
        expect(parent?.traceId).toBeTruthy()
        expect(parent?.spanId).toBeTruthy()
        const intervals = request.spans.filter(
          (span) => span.attributes?.['next.rsc.kind'] === 'component'
        )
        expect(intervals).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              attributes: expect.objectContaining({
                'next.span_name': 'render DecoderObservedContent',
                'next.rsc.observation': 'decoded',
              }),
            }),
          ])
        )
        for (const interval of intervals) {
          expect(interval.traceId).toBe(parent!.traceId)
          expect(interval.parentSpanId).toBe(parent!.spanId)
          expect(interval.spanId).toBeTruthy()
        }
        expect(new Set(intervals.map((span) => span.spanId)).size).toBe(
          intervals.length
        )
        const observedContent = intervals.filter(
          (span) =>
            span.attributes?.['next.span_name'] ===
            'render DecoderObservedContent'
        )
        const intervalKeys = observedContent.map((span) =>
          JSON.stringify([
            span.attributes?.['next.rsc.render_id'],
            span.startTime,
            span.durationMs,
          ])
        )
        expect(new Set(intervalKeys).size).toBe(intervalKeys.length)
      })
    }

    const initialRequestId = await browser.eval('self.__next_r')
    await retry(async () => {
      const snapshot = await readSnapshot()
      expect(snapshot.requests).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            htmlRequestId: initialRequestId,
            route: '/decoder-observations',
            spans: expect.arrayContaining([
              expect.objectContaining({
                attributes: expect.objectContaining({
                  'next.rsc.kind': 'component',
                }),
              }),
            ]),
          }),
        ])
      )
    })

    const beforeNavigation = await existingRequestIds()
    await browser.elementById('decoder-navigation').click()
    const generation = await browser.elementById('decoder-generation').text()
    expect(generation).not.toBe('')
    expect(navigation).toBeDefined()
    await expectDecodedTimings(navigation!, beforeNavigation)

    const beforeAction = await existingRequestIds()
    await browser.elementById('decoder-rerender').click()
    await retry(async () => {
      expect(await browser.elementById('decoder-generation').text()).not.toBe(
        generation
      )
    })
    expect(action).toBeDefined()
    expect(action!.requestId).not.toBe(navigation!.requestId)
    expect(action!.htmlRequestId).toBe(navigation!.htmlRequestId)
    await expectDecodedTimings(action!, beforeAction)
    await waitForNoRedbox(browser)
  })

  function createRequest(index: number, fetchCount = 0): RequestInsight {
    return {
      requestId: `request-${index}`,
      kind: 'request',
      source: 'page',
      htmlRequestId: `page-${index}`,
      route: `/route-${index}`,
      startTime: index,
      status: 'ok',
      spans: [],
      fetches: Array.from({ length: fetchCount }, (_, fetchIndex) => ({
        durationMs: fetchIndex + 1,
        statusCode: 200,
        cacheStatus: 'miss',
        method: 'GET',
        url: `https://example.com/fetch-${fetchIndex}`,
      })),
    }
  }

  async function openRequestInsightsPanel(
    browser: Awaited<ReturnType<typeof next.browser>>
  ) {
    await toggleDevToolsIndicatorPopover(browser)
    await browser.elementByCss('[data-request-insights]').click()
    await browser.waitForElementByCss('.request-insights-list-toolbar')
    // The panel selector menu stays mounted for its exit animation and its
    // click-outside handler would close the freshly opened panel. Wait for
    // it to fully unmount before interacting with the panel.
    await retry(async () => {
      const selectorMenuGone = await browser.eval(() => {
        const root = document.querySelector('nextjs-portal')?.shadowRoot
        return !root?.querySelector('#nextjs-dev-tools-menu')
      })
      expect(selectorMenuGone).toBe(true)
    })
  }

  async function patchRequestInsightsConfig(patch: {
    showInternal?: boolean
    verbose?: boolean
  }) {
    const response = await next.fetch('/__nextjs_devtools_config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ requestInsights: patch }),
    })
    expect(response.status).toBe(204)
  }

  let shouldResetRequestInsightsConfig = false
  afterEach(async () => {
    if (!shouldResetRequestInsightsConfig) {
      return
    }

    await patchRequestInsightsConfig({
      showInternal: false,
      verbose: false,
    })
    shouldResetRequestInsightsConfig = false
  })

  async function runWithResponse(body: unknown, args: string[]) {
    const requestedPaths: string[] = []
    const server = createServer((req, res) => {
      requestedPaths.push(req.url ?? '')
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify(body))
    })

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve)
    })

    try {
      const address = server.address() as AddressInfo
      const result = await next.runCommand([
        'experimental-request-insights',
        ...args,
        '--url',
        `http://127.0.0.1:${address.port}`,
      ])
      return { result, requestedPaths }
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()))
      })
    }
  }

  it('discovers the running dev server from the project lockfile', async () => {
    // A stale default lock from an earlier run must not shadow `build/dev/lock`.
    await next.patchFile(
      '.next/dev/lock',
      JSON.stringify({
        pid: process.pid,
        port: 1,
        hostname: 'localhost',
        appUrl: 'http://localhost:1',
        startedAt: 0,
      })
    )
    const result = await next.runCommand([
      'experimental-request-insights',
      'list',
    ])

    if (result.code !== 0) {
      throw new Error(result.cliOutput)
    }
    expect(result.cliOutput).toMatch(
      /No request insights captured yet|retained requests \(newest first\)/
    )

    const json = await next.runCommand([
      'experimental-request-insights',
      'list',
      '--json',
    ])
    expect(json.code).toBe(0)
    expect(JSON.parse(json.cliOutput)).toHaveProperty('requests')
  })

  it('keeps outer server and app render spans on the same request', async () => {
    const existingRequestIds = new Set(
      (
        (await next
          .fetch('/_next/development/request-insights')
          .then((response) => response.json())) as {
          requests: RequestInsight[]
        }
      ).requests.map((request) => request.requestId)
    )
    await next.render('/')

    await retry(async () => {
      const snapshot = (await next
        .fetch('/_next/development/request-insights')
        .then((response) => response.json())) as {
        requests: RequestInsight[]
      }
      const pageRequests = snapshot.requests.filter(
        (request) =>
          !existingRequestIds.has(request.requestId) &&
          request.kind !== 'instant-insights' &&
          request.route === '/'
      )
      const requestsWithRelevantSpans = pageRequests.filter((request) =>
        request.spans.some((span) => {
          const spanType = span.attributes?.['next.span_type']
          return (
            spanType === 'BaseServer.handleRequest' ||
            spanType === 'AppRender.getBodyResult'
          )
        })
      )

      expect(requestsWithRelevantSpans).toHaveLength(1)
      expect(
        requestsWithRelevantSpans[0].spans.map(
          (span) => span.attributes?.['next.span_type']
        )
      ).toEqual(
        expect.arrayContaining([
          'Router.invokeRender',
          'BaseServer.handleRequest',
          'AppRender.getBodyResult',
        ])
      )
    })
  })

  it.each([
    ['/catalog/available', 200, 'Rewritten legacy page', '/legacy/[slug]'],
    [
      '/catalog/missing',
      404,
      'Request Insights fallback page',
      '/legacy/[slug]',
    ],
    ['/catalog/error', 500, null, '/legacy/[slug]'],
    [
      '/unmatched-insight',
      404,
      'Request Insights fallback page',
      '/_not-found',
    ],
    [
      '/route-retry/accepted',
      200,
      'Specific App Router match',
      '/route-retry/[slug]',
    ],
    [
      '/route-retry/declined',
      200,
      'Retried Pages Router match',
      '/route-retry/[...rest]',
    ],
  ])('records the request route for %s', async (url, status, marker, route) => {
    const response = await next.fetch(url)
    expect(response.status).toBe(status)
    const body = await response.text()
    if (marker !== null) {
      expect(body).toContain(marker)
    }

    await retry(async () => {
      const snapshot = (await next
        .fetch('/_next/development/request-insights')
        .then((response) => response.json())) as { requests: RequestInsight[] }
      const requests = snapshot.requests.filter(
        (request) => request.kind === 'request' && request.url === url
      )
      expect(requests).toHaveLength(1)
      expect(requests[0]).toMatchObject({
        route,
        completedAt: expect.any(Number),
      })
      if (status === 404) {
        expect(requests[0].spans).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              attributes: expect.objectContaining({
                'next.route': '/_not-found',
              }),
            }),
          ])
        )
      }
    })
  })

  it('keeps the rendered route when the proxy records spans', async () => {
    const existingRequestIds = new Set(
      (
        (await next
          .fetch('/_next/development/request-insights')
          .then((response) => response.json())) as {
          requests: RequestInsight[]
        }
      ).requests.map((request) => request.requestId)
    )

    expect((await next.fetch('/api/proxied-route?proxy-fetch=1')).status).toBe(
      200
    )
    expect((await next.fetch('/proxied?proxy-fetch=1')).status).toBe(200)

    await retry(async () => {
      const snapshot = (await next
        .fetch('/_next/development/request-insights')
        .then((response) => response.json())) as {
        requests: RequestInsight[]
      }
      for (const [pathname, route] of [
        ['/api/proxied-route', '/api/proxied-route'],
        ['/proxied', '/proxied'],
      ]) {
        const request = snapshot.requests.find(
          (candidate) =>
            !existingRequestIds.has(candidate.requestId) &&
            candidate.kind !== 'instant-insights' &&
            candidate.url?.split('?')[0] === pathname
        )
        expect(request?.route).toBe(route)
        expect(
          request?.spans.find(
            (span) =>
              span.attributes?.['next.span_type'] ===
                'BaseServer.handleRequest' && span.name !== 'GET'
          )?.name
        ).toBe(`GET ${route}`)
      }
    })
  })

  it('records route module loading and preparation spans', async () => {
    const existingRequestIds = new Set(
      (
        (await next
          .fetch('/_next/development/request-insights')
          .then((response) => response.json())) as {
          requests: RequestInsight[]
        }
      ).requests.map((request) => request.requestId)
    )

    const response = await next.fetch('/api/source?route-module-spans=1')
    expect(response.status).toBe(200)
    await response.json()

    await retry(async () => {
      const snapshot = (await next
        .fetch('/_next/development/request-insights')
        .then((insightsResponse) => insightsResponse.json())) as {
        requests: RequestInsight[]
      }
      const matchingRequests = snapshot.requests.filter(
        (request) =>
          !existingRequestIds.has(request.requestId) &&
          request.url === '/api/source?query=redacted' &&
          request.kind !== 'instant-insights'
      )

      expect(matchingRequests).toHaveLength(1)
      const request = matchingRequests[0]
      const loadSpans = request.spans.filter(
        (span) =>
          span.attributes?.['next.span_type'] ===
          'LoadComponents.loadRouteModule'
      )
      const loadComponentsSpans = request.spans.filter(
        (span) =>
          span.attributes?.['next.span_type'] ===
          'LoadComponents.loadComponents'
      )
      const prepareSpans = request.spans.filter(
        (span) => span.attributes?.['next.span_type'] === 'RouteModule.prepare'
      )
      const renderResponseComponentsSpans = request.spans.filter(
        (span) =>
          span.attributes?.['next.span_type'] ===
          'BaseServer.renderToResponseWithComponents'
      )
      const userlandSpans = request.spans.filter(
        (span) =>
          span.attributes?.['next.span_type'] ===
          'AppRouteRouteModule.loadUserland'
      )
      const manifestSpans = request.spans.filter(
        (span) =>
          span.attributes?.['next.span_type'] === 'RouteModule.loadManifests'
      )

      expect(loadComponentsSpans).toHaveLength(1)
      expect(prepareSpans).toHaveLength(1)
      expect(renderResponseComponentsSpans).toHaveLength(1)
      const rootSpans = request.spans.filter(
        (span) =>
          span.attributes?.['next.span_type'] === 'BaseServer.handleRequest' &&
          span.traceId === prepareSpans[0].traceId
      )
      expect(rootSpans).toHaveLength(1)
      const rootSpan = rootSpans[0]
      expect(loadSpans).toEqual([
        expect.objectContaining({
          name: 'load route module',
          parentSpanId: loadComponentsSpans[0].spanId,
          durationMs: expect.any(Number),
          status: 'ok',
          traceId: rootSpan.traceId,
          attributes: {
            'next.span_category': 'nextjs',
            'next.span_name': 'load route module',
            'next.span_type': 'LoadComponents.loadRouteModule',
          },
        }),
      ])
      expect(prepareSpans).toEqual([
        expect.objectContaining({
          name: 'prepare route module',
          parentSpanId: renderResponseComponentsSpans[0].spanId,
          durationMs: expect.any(Number),
          status: 'ok',
          traceId: rootSpan.traceId,
          attributes: {
            'next.span_category': 'nextjs',
            'next.span_name': 'prepare route module',
            'next.span_type': 'RouteModule.prepare',
          },
        }),
      ])
      expect(userlandSpans).toEqual([
        expect.objectContaining({
          name: 'load app route module',
          parentSpanId: renderResponseComponentsSpans[0].spanId,
          durationMs: expect.any(Number),
          status: 'ok',
          traceId: rootSpan.traceId,
          attributes: {
            'next.route': '/api/source',
            'next.span_category': 'nextjs',
            'next.span_name': 'load app route module',
            'next.span_type': 'AppRouteRouteModule.loadUserland',
          },
        }),
      ])
      expect(manifestSpans).toEqual([
        expect.objectContaining({
          name: 'load route manifests',
          parentSpanId: prepareSpans[0].spanId,
          durationMs: expect.any(Number),
          status: 'ok',
          traceId: rootSpan.traceId,
          attributes: {
            'next.span_category': 'nextjs',
            'next.span_name': 'load route manifests',
            'next.span_type': 'RouteModule.loadManifests',
          },
        }),
      ])

      for (const span of [
        ...loadSpans,
        ...prepareSpans,
        ...userlandSpans,
        ...manifestSpans,
      ]) {
        expect(Number.isFinite(span.durationMs)).toBe(true)
        expect(span.durationMs).toBeGreaterThanOrEqual(0)
      }
    })
  })

  it.each(['supported', 'unsupported', 'invalid reply'] as const)(
    'keeps HMR working during Request Insights recovery (%s)',
    async (mode) => {
      const suffix = mode.replaceAll(' ', '-')
      const snapshotPath = `/products/insights-recovery-snapshot-${suffix}`
      const livePath = `/products/insights-recovery-live-${suffix}`
      // Compile the dynamic route before opening webpack's HMR connection.
      expect((await next.fetch('/products/warm-for-recovery')).status).toBe(200)
      let connections = 0
      let observerSynced = false
      let observerReplies = 0
      let requests = 0
      let replies = 0
      let dispatched = 0
      let receivedLiveUpdate = false
      let snapshotHasRequest = false
      let rejectDelta: (() => void) | undefined
      let deliverSnapshot: (() => void) | undefined
      let sendServerComponentChanges: (() => void) | undefined
      const browser = await next.browser('/', {
        beforePageLoad(page) {
          return page.routeWebSocket(/\/_next\/hmr/, (client) => {
            const server = client.connectToServer()
            if (client.url().endsWith('?insights-observer')) {
              server.onMessage((message) => {
                if (typeof message !== 'string') return
                const { type } = JSON.parse(message)
                if (type === 'sync') observerSynced = true
                if (type === 'requestInsightsSnapshot') observerReplies++
                client.send(message)
              })
              return
            }

            connections++
            sendServerComponentChanges = () =>
              client.send(JSON.stringify({ type: 'serverComponentChanges' }))
            client.onMessage((message) => {
              if (typeof message === 'string') {
                const { event } = JSON.parse(message)
                if (event === 'requestInsightsResync') {
                  requests++
                  // A duplicate reaching the server must not produce a second reply.
                  server.send(message)
                }
                if (event === 'server-component-reload-page') dispatched++
              }
              server.send(message)
            })
            server.onMessage((message) => {
              if (typeof message === 'string') {
                const parsed = JSON.parse(message)
                if (parsed.type === 'sync') {
                  const row = parsed.requestInsights?.requests.at(-1)
                  if (row) {
                    rejectDelta = () => {
                      const delta = JSON.stringify({
                        type: 'requestInsightsWindowUpdate',
                        insight: {
                          ...row,
                          spanOffset: row.spanWindowStart,
                          fetchOffset: row.fetches.length + 1,
                          spans: [],
                          fetches: [],
                        },
                      })
                      client.send(delta)
                      client.send(delta)
                    }
                  }
                  if (mode === 'unsupported') {
                    delete parsed.requestInsightsResync
                    client.send(JSON.stringify(parsed))
                    return
                  }
                }
                if (parsed.type === 'requestInsightsSnapshot') {
                  replies++
                  snapshotHasRequest = parsed.snapshot.requests.some(
                    (request: { url?: string }) =>
                      request.url?.endsWith(snapshotPath)
                  )
                  deliverSnapshot = () =>
                    client.send(
                      mode === 'invalid reply'
                        ? JSON.stringify({ ...parsed, snapshot: null })
                        : message
                    )
                  return
                }
                if (parsed.type === 'requestInsightsWindowUpdate') {
                  const url: string | undefined = parsed.insight.url
                  if (url?.endsWith(livePath)) receivedLiveUpdate = true
                  // This request should reach the overlay only via the snapshot.
                  if (url?.endsWith(snapshotPath)) return
                }
              }
              client.send(message)
            })
          })
        },
      })
      await browser.eval(() => {
        document.body.dataset.insightsRecovery = 'original document'
        const url = new URL('/_next/hmr?insights-observer', location.href)
        url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'
        const observer = new WebSocket(url)
        observer.addEventListener('message', () => {})
      })
      await retry(() => {
        expect(observerSynced).toBe(true)
        expect(rejectDelta).toBeDefined()
      })
      await openRequestInsightsPanel(browser)
      expect((await next.fetch(snapshotPath)).status).toBe(200)
      rejectDelta!()
      sendServerComponentChanges!()
      await retry(() => expect(dispatched).toBe(1))
      if (mode !== 'unsupported') {
        await retry(() => expect(deliverSnapshot).toBeDefined())
        expect(snapshotHasRequest).toBe(true)
        deliverSnapshot!()
        if (mode === 'supported') {
          await retry(async () => {
            const panel = await browser.elementByCss('.request-insights-panel')
            expect(await panel.text()).toContain(snapshotPath)
          })
        }
      }
      expect((await next.fetch(livePath)).status).toBe(200)
      await retry(() => expect(receivedLiveUpdate).toBe(true))
      sendServerComponentChanges!()
      await retry(() => expect(dispatched).toBe(2))
      await retry(async () => {
        const text = await browser
          .elementByCss('.request-insights-panel')
          .text()
        if (mode === 'supported') {
          expect(text).toContain(snapshotPath)
          expect(text).toContain(livePath)
        } else {
          expect(text).not.toContain(snapshotPath)
          expect(text).not.toContain(livePath)
        }
      })
      expect(connections).toBe(1)
      expect(requests).toBe(mode === 'unsupported' ? 0 : 1)
      expect(replies).toBe(mode === 'unsupported' ? 0 : 1)
      expect(observerReplies).toBe(0)
      expect(
        await browser.eval(() => document.body.dataset.insightsRecovery)
      ).toBe('original document')
    }
  )

  it('sends the initial Request Insights snapshot only to the connecting tab', async () => {
    expect((await next.fetch('/')).status).toBe(200)
    const livePath = '/products/after-second-tab-connects'
    const first = { snapshots: 0, sawLiveUpdate: false }
    const second = { snapshots: 0, sawLiveUpdate: false }

    function observe(page: Page, tab: typeof first) {
      page.on('websocket', (socket) => {
        if (new URL(socket.url()).pathname !== '/_next/hmr') return
        socket.on('framereceived', ({ payload }) => {
          if (typeof payload !== 'string') return
          const message = JSON.parse(payload)
          if (message.type === 'sync' && message.requestInsights) {
            tab.snapshots++
          }
          if (
            message.type === 'requestInsightsWindowUpdate' &&
            message.insight.url === livePath
          ) {
            tab.sawLiveUpdate = true
          }
        })
      })
    }

    let firstPage!: Page
    await next.browser('/', {
      beforePageLoad(page) {
        firstPage = page
        observe(page, first)
      },
    })
    await retry(() => expect(first.snapshots).toBe(1))

    const secondPage = await firstPage.context().newPage()
    try {
      observe(secondPage, second)
      await secondPage.goto(firstPage.url())
      await retry(() => expect(second.snapshots).toBe(1))

      expect((await next.fetch(livePath)).status).toBe(200)
      // A later frame on both sockets makes the duplicate check deterministic.
      await retry(() => {
        expect(first.sawLiveUpdate).toBe(true)
        expect(second.sawLiveUpdate).toBe(true)
      })
      expect(first.snapshots).toBe(1)
      expect(second.snapshots).toBe(1)
    } finally {
      await secondPage.close()
    }
  })

  it('resumes live Request Insights from the HMR snapshot on reconnect', async () => {
    // Compile the route before the handshake. Webpack intentionally reloads
    // on reconnect if its compilation hash changed while the page was open.
    expect((await next.fetch('/products/warm-for-reconnect')).status).toBe(200)
    let connections = 0
    let closeSocket!: () => Promise<void>
    let synced = 0
    const browser = await next.browser('/', {
      beforePageLoad(page) {
        return page.routeWebSocket(/\/_next\/hmr/, (client) => {
          connections++
          const server = client.connectToServer()
          closeSocket = () => server.close()
          server.onMessage((message) => {
            if (
              typeof message === 'string' &&
              JSON.parse(message).type === 'sync'
            ) {
              synced++
            }
            client.send(message)
          })
        })
      },
    })
    await retry(() => expect(synced).toBe(1))
    await openRequestInsightsPanel(browser)
    expect((await next.fetch('/products/before-reconnect')).status).toBe(200)
    await retry(async () => {
      const list = await browser.elementByCss('.request-insights-panel')
      expect(await list.text()).toContain('/products/before-reconnect')
    })
    await closeSocket()
    await retry(() => expect(synced).toBe(2))
    expect((await next.fetch('/products/after-reconnect')).status).toBe(200)
    await retry(async () => {
      const list = await browser.elementByCss('.request-insights-panel')
      const text = await list.text()
      expect(text).toContain('/products/before-reconnect')
      expect(text).toContain('/products/after-reconnect')
    })
    expect(connections).toBe(2)
  })

  it('classifies static files as assets in the serialized snapshot', async () => {
    const response = await next.fetch('/request-insights-asset.svg')
    expect(response.status).toBe(200)
    await response.text()

    await retry(async () => {
      const snapshot = (await next
        .fetch('/_next/development/request-insights')
        .then((insightsResponse) => insightsResponse.json())) as {
        requests: RequestInsight[]
      }
      const request = snapshot.requests.find(
        (candidate) =>
          candidate.url === '/request-insights-asset.svg' &&
          candidate.kind !== 'instant-insights'
      )

      expect(request).toEqual(expect.objectContaining({ source: 'asset' }))
    })
  })

  it('does not classify an asset URL rewritten by proxy as an asset', async () => {
    const existingRequestIds = new Set(
      (
        (await next
          .fetch('/_next/development/request-insights')
          .then((insightsResponse) => insightsResponse.json())) as {
          requests: RequestInsight[]
        }
      ).requests.map((request) => request.requestId)
    )

    const response = await next.fetch(
      '/request-insights-asset.svg?rewrite-to-page=1'
    )
    expect(response.status).toBe(200)
    expect(await response.text()).toContain('behind proxy')

    await retry(async () => {
      const snapshot = (await next
        .fetch('/_next/development/request-insights')
        .then((insightsResponse) => insightsResponse.json())) as {
        requests: RequestInsight[]
      }
      const request = snapshot.requests.find(
        (candidate) =>
          candidate.route === '/behind-proxy' &&
          !existingRequestIds.has(candidate.requestId) &&
          candidate.kind !== 'instant-insights'
      )

      expect(request).toEqual(expect.objectContaining({ source: 'page' }))
    })
  })

  it('does not attribute Request Insights bookkeeping to the app', async () => {
    const outputIndex = next.cliOutput.length
    const browser = await next.browser('/safe-clock')

    await retry(async () => {
      expect(await browser.elementByCss('p').text()).toBe('safe clock')
    })
    await waitForNoRedbox(browser)
    expect(next.cliOutput.slice(outputIndex)).not.toContain(
      'Route "/safe-clock": Next.js encountered the unstable value `Date.now()` while prerendering.'
    )
  })

  it('still reports genuine app wall-clock access with app source attribution', async () => {
    const outputIndex = next.cliOutput.length
    await next.browser('/app-date-now')

    await retry(() => {
      const output = next.cliOutput.slice(outputIndex)
      expect(output).toContain(
        'Route "/app-date-now": Next.js encountered the unstable value `Date.now()` while prerendering.'
      )
      expect(output).toMatch(/at Page \(app\/app-date-now\/page\.tsx:\d+:\d+\)/)
    })
  })

  it('records Instant Insights phases without replaying the request React timings', async () => {
    await next.browser('/instant-insights')

    await retry(async () => {
      const snapshot = (await next
        .fetch('/_next/development/request-insights')
        .then((response) => response.json())) as {
        requests: RequestInsight[]
      }
      const routeInsights = snapshot.requests.filter(
        (request) => request.route === '/instant-insights'
      )
      const instantInsights = routeInsights.find(
        (request) => request.kind === 'instant-insights'
      )
      const request = routeInsights.find(
        (item) =>
          item.kind === 'request' &&
          item.requestId === instantInsights?.parentRequestId
      )

      expect(instantInsights).toEqual(
        expect.objectContaining({
          kind: 'instant-insights',
          durationMs: expect.any(Number),
          status: 'ok',
        })
      )
      expect(instantInsights?.htmlRequestId).toBe(request?.htmlRequestId)
      expect(instantInsights?.parentRequestId).toBe(request?.requestId)
      const rootSpans = instantInsights?.spans.filter(
        (span) =>
          span.attributes?.['next.span_type'] === 'AppRender.instantInsights' &&
          span.name === 'Instant Insights'
      )
      expect(rootSpans?.length).toBeGreaterThan(0)
      for (const rootSpan of rootSpans ?? []) {
        expect(rootSpan.parentSpanId).toBeUndefined()
      }

      const pipelineSpanTypes = [
        'AppRender.instantInsights.prepareValidation',
        'AppRender.instantInsights.runValidation',
      ]
      const pipelineSpans = instantInsights?.spans.filter((span) =>
        pipelineSpanTypes.includes(
          span.attributes?.['next.span_type'] as string
        )
      )
      expect(
        pipelineSpans?.map((span) => span.attributes?.['next.span_type'])
      ).toEqual(
        expect.arrayContaining([
          'AppRender.instantInsights.prepareValidation',
          'AppRender.instantInsights.runValidation',
        ])
      )
      for (const span of pipelineSpans ?? []) {
        expect(
          rootSpans?.some((rootSpan) => rootSpan.spanId === span.parentSpanId)
        ).toBe(true)
      }

      const runValidationSpan = pipelineSpans?.find(
        (span) =>
          span.attributes?.['next.span_type'] ===
          'AppRender.instantInsights.runValidation'
      )
      const spansById = new Map(
        instantInsights?.spans.flatMap((span) =>
          span.spanId ? [[span.spanId, span] as const] : []
        )
      )
      const isDescendantOfRunValidation = (
        span: RequestInsight['spans'][number] | undefined
      ) => {
        const visited = new Set<string>()
        let ancestor = span
        while (
          ancestor?.parentSpanId &&
          ancestor.parentSpanId !== runValidationSpan?.spanId
        ) {
          expect(visited.has(ancestor.parentSpanId)).toBe(false)
          visited.add(ancestor.parentSpanId)
          ancestor = spansById.get(ancestor.parentSpanId)
        }
        return ancestor?.parentSpanId === runValidationSpan?.spanId
      }
      expect(
        instantInsights?.spans.filter(
          (span) =>
            isDescendantOfRunValidation(span) &&
            String(span.attributes?.['next.span_type']).startsWith(
              'ReactServerComponents.'
            )
        )
      ).toEqual([])
      if (isTurbopack) {
        expect(
          request?.spans.some(
            (span) =>
              span.attributes?.['next.span_type'] ===
                'ReactServerComponents.component' &&
              span.attributes?.['next.rsc.observation'] === 'decoded'
          )
        ).toBe(true)
      }
      const workerLoadSpan = instantInsights?.spans.find(
        (span) =>
          span.attributes?.['next.span_type'] ===
          'LoadComponents.loadRouteModule'
      )
      for (const spanType of [
        'AppRender.instantInsights.warmup',
        'AppRender.instantInsights.staticShell',
      ]) {
        const phase = instantInsights?.spans.find(
          (span) => span.attributes?.['next.span_type'] === spanType
        )
        expect(phase).toEqual(
          expect.objectContaining({
            parentSpanId: runValidationSpan?.spanId,
            traceId: runValidationSpan?.traceId,
            status: 'ok',
            durationMs: expect.any(Number),
          })
        )
      }
      if (isTurbopack) {
        expect(workerLoadSpan).toEqual(
          expect.objectContaining({
            name: 'load route module',
            traceId: runValidationSpan?.traceId,
            status: 'ok',
          })
        )
        expect(isDescendantOfRunValidation(workerLoadSpan)).toBe(true)
      } else {
        // The dev validation worker only runs with Turbopack. Do not invent a
        // worker span for the in-process Webpack validation path.
        expect(workerLoadSpan).toBeUndefined()
      }

      expect(
        request?.spans.some(
          (span) =>
            span.attributes?.['next.span_type'] ===
              'AppRender.instantInsights' ||
            pipelineSpanTypes.includes(
              span.attributes?.['next.span_type'] as string
            )
        )
      ).toBe(false)
    })
  })

  it('persists verbose trace settings', async () => {
    const browser = await next.browser('/instant-insights')
    shouldResetRequestInsightsConfig = true

    function getSettingsMenuState(): Promise<{
      open: boolean
      checked: string | null
      diagnosisVisible: boolean
    }> {
      return browser.eval(() => {
        const root = document.querySelector('nextjs-portal')?.shadowRoot
        const item = Array.from(
          root?.querySelectorAll('.request-insights-settings-item') ?? []
        ).find((candidate) => candidate.textContent?.includes('Verbose traces'))
        return {
          open: !!root?.querySelector('.request-insights-settings-menu'),
          checked:
            item
              ?.querySelector('.request-insights-settings-checkbox')
              ?.getAttribute('data-checked') ?? null,
          diagnosisVisible: Boolean(
            root?.querySelector('.request-insights-diagnosis')
          ),
        }
      })
    }

    function getSpanRowCount(): Promise<number> {
      return browser.eval(() => {
        const root = document.querySelector('nextjs-portal')?.shadowRoot
        return root?.querySelectorAll('.request-insights-span-row').length ?? 0
      })
    }

    await openRequestInsightsPanel(browser)
    await retry(async () => {
      const selectedRegularRequest = await browser.eval(() => {
        const root = document.querySelector('nextjs-portal')?.shadowRoot
        const row = Array.from(
          root?.querySelectorAll<HTMLButtonElement>('.request-insights-row') ??
            []
        ).find(
          (candidate) =>
            !candidate.textContent?.includes('Instant Insights') &&
            !candidate.textContent?.includes('Background')
        )
        row?.click()
        return row !== undefined
      })
      expect(selectedRegularRequest).toBe(true)
    })
    await browser.elementByCss('.request-insights-settings-trigger').click()

    await retry(async () => {
      expect(await getSettingsMenuState()).toEqual({
        open: true,
        checked: null,
        diagnosisVisible: false,
      })
    })

    let defaultSpanRowCount = 0
    await retry(async () => {
      defaultSpanRowCount = await getSpanRowCount()
      expect(defaultSpanRowCount).toBeGreaterThan(0)
    })

    await browser
      .elementByCss(
        '.request-insights-settings-item:has-text("Verbose traces")'
      )
      .click()

    await retry(async () => {
      expect(await getSettingsMenuState()).toEqual({
        open: true,
        checked: 'true',
        diagnosisVisible: true,
      })
      expect(await getSpanRowCount()).toBeGreaterThan(defaultSpanRowCount)
    })

    await retry(async () => {
      const config = JSON.parse(
        await next.readFile('build/dev/cache/next-devtools-config.json')
      )
      expect(config.requestInsights?.verbose).toBe(true)
    })

    await browser.elementByCss('.request-insights-details').click()
    await retry(async () => {
      expect((await getSettingsMenuState()).open).toBe(false)
    })

    await browser.refresh()
    await openRequestInsightsPanel(browser)
    await browser.elementByCss('.request-insights-settings-trigger').click()

    await retry(async () => {
      expect(await getSettingsMenuState()).toEqual({
        open: true,
        checked: 'true',
        diagnosisVisible: true,
      })
    })
  })

  it('restores Internal activity across an overlay reload', async () => {
    const browser = await next.browser('/instant-insights')
    shouldResetRequestInsightsConfig = true

    await patchRequestInsightsConfig({ showInternal: true })
    await retry(async () => {
      const config = JSON.parse(
        await next.readFile('build/dev/cache/next-devtools-config.json')
      )
      expect(config.requestInsights?.showInternal).toBe(true)
    })

    await browser.refresh()
    await browser.elementById('emit-request-insights-snapshot').click()
    await openRequestInsightsPanel(browser)
    await browser.elementByCss('.request-insights-settings-trigger').click()

    await retry(async () => {
      const state = await browser.eval(() => {
        const root = document.querySelector('nextjs-portal')?.shadowRoot
        const item = Array.from(
          root?.querySelectorAll('.request-insights-settings-item') ?? []
        ).find((candidate) =>
          candidate.textContent?.includes('Internal activity')
        )
        return {
          checked:
            item
              ?.querySelector('.request-insights-settings-checkbox')
              ?.getAttribute('data-checked') ?? null,
          syntheticInternalVisible: Array.from(
            root?.querySelectorAll(
              '.request-insights-row[data-internal="true"]'
            ) ?? []
          ).some((row) =>
            row.getAttribute('aria-label')?.includes('/synthetic-internal')
          ),
        }
      })

      expect(state).toEqual({
        checked: 'true',
        syntheticInternalVisible: true,
      })
    })

    await browser.elementByCss('.request-insights-settings-trigger').click()
    await browser
      .elementByCss('.request-insights-row[aria-label*="/synthetic-internal"]')
      .click()
    await retry(async () => {
      expect(
        await browser.elementByCss('.request-insights-overview').text()
      ).toContain('1 span, 3 omitted')
    })
  })

  it('contains Request Insights scrolling inside the overlay panes', async () => {
    const browser = await next.browser('/instant-insights')

    await browser.eval(() =>
      Promise.all(
        Array.from({ length: 40 }, (_, index) =>
          fetch(`/api/source?scroll-test=${index}`)
        )
      )
    )
    await openRequestInsightsPanel(browser)

    await retry(async () => {
      const state = await browser.eval(() => {
        document.body.style.minHeight = '300vh'
        window.scrollTo(0, 200)

        const root = document.querySelector('nextjs-portal')?.shadowRoot
        const list = root?.querySelector<HTMLElement>(
          '.request-insights-list-scroll'
        )
        const details = root?.querySelector<HTMLElement>(
          '.request-insights-details'
        )
        const row = root?.querySelector<HTMLElement>('.request-insights-row')
        const pageScrollBefore = window.scrollY

        if (list) {
          list.scrollTop = list.scrollHeight
          list.scrollBy({ top: 100 })
        }

        return {
          detailsOverscroll: details
            ? getComputedStyle(details).overscrollBehaviorY
            : null,
          listOverflow: list ? getComputedStyle(list).overflowY : null,
          listOverscroll: list
            ? getComputedStyle(list).overscrollBehaviorY
            : null,
          nativeScrollbarWidth: list
            ? getComputedStyle(list).scrollbarWidth
            : null,
          overlayScrollbarVisible: Boolean(
            root?.querySelector('.request-insights-list-scrollbar')
          ),
          rowFillsViewport:
            list && row
              ? row.getBoundingClientRect().right ===
                list.getBoundingClientRect().right
              : false,
          rowContentContained: row
            ? row.scrollHeight <= row.clientHeight
            : false,
          listScrollable: list
            ? list.scrollHeight > list.clientHeight && list.scrollTop > 0
            : false,
          mountedRowCount:
            root?.querySelectorAll('.request-insights-row').length ?? 0,
          pageScrollBefore,
          pageScrollAfter: window.scrollY,
        }
      })

      expect(state).toEqual({
        detailsOverscroll: 'contain',
        listOverflow: 'auto',
        listOverscroll: 'contain',
        nativeScrollbarWidth: 'none',
        overlayScrollbarVisible: true,
        rowContentContained: true,
        rowFillsViewport: true,
        listScrollable: true,
        mountedRowCount: expect.any(Number),
        pageScrollBefore: 200,
        pageScrollAfter: 200,
      })
      expect(state.mountedRowCount).toBeGreaterThan(0)
      expect(state.mountedRowCount).toBeLessThan(80)
    })
  })

  it('hides internal activity behind the settings menu', async () => {
    const browser = await next.browser('/instant-insights')
    shouldResetRequestInsightsConfig = true

    function getSettingsMenuItems(): Promise<
      Array<{ label: string | undefined; checked: string | null }>
    > {
      return browser.eval(() => {
        const root = document.querySelector('nextjs-portal')?.shadowRoot
        return Array.from(
          root?.querySelectorAll('.request-insights-settings-item') ?? []
        ).map((item) => ({
          label: item.textContent?.trim(),
          checked:
            item
              .querySelector('.request-insights-settings-checkbox')
              ?.getAttribute('data-checked') ?? null,
        }))
      })
    }

    await openRequestInsightsPanel(browser)

    await retry(async () => {
      const state = await browser.eval(() => {
        const root = document.querySelector('nextjs-portal')?.shadowRoot
        const rows = Array.from(
          root?.querySelectorAll('.request-insights-row') ?? []
        )
        return {
          rowCount: rows.length,
          hasInstantInsightsRow: rows.some((row) =>
            row.textContent?.includes('Instant Insights')
          ),
        }
      })

      expect(state.rowCount).toBeGreaterThan(0)
      expect(state.hasInstantInsightsRow).toBe(false)
    })

    await browser.elementByCss('.request-insights-settings-trigger').click()
    await retry(async () => {
      expect(await getSettingsMenuItems()).toEqual([
        { label: 'Pause updates', checked: null },
        { label: 'Internal activity', checked: null },
        { label: 'Verbose traces', checked: null },
      ])
    })

    await browser
      .elementByCss(
        '.request-insights-settings-item:has-text("Internal activity")'
      )
      .click()
    await browser
      .elementByCss(
        '.request-insights-settings-item:has-text("Verbose traces")'
      )
      .click()

    await retry(async () => {
      const internalRows = await browser.eval(() => {
        const root = document.querySelector('nextjs-portal')?.shadowRoot
        return Array.from(
          root?.querySelectorAll(
            '.request-insights-row[data-internal="true"]'
          ) ?? []
        ).map((row) => ({
          nested: row.hasAttribute('data-nested'),
          label: row.textContent ?? '',
        }))
      })

      expect(await getSettingsMenuItems()).toEqual([
        { label: 'Pause updates', checked: null },
        { label: 'Internal activity', checked: 'true' },
        { label: 'Verbose traces', checked: 'true' },
      ])
      expect(internalRows.length).toBeGreaterThan(0)
      expect(internalRows.some((row) => row.nested)).toBe(true)
      for (const row of internalRows) {
        expect(row.label).toContain('Instant Insights')
      }
    })

    await retry(async () => {
      const config = JSON.parse(
        await next.readFile('build/dev/cache/next-devtools-config.json')
      )
      expect(config.requestInsights).toEqual({
        showInternal: true,
        verbose: true,
      })
    })

    await browser.elementByCss('.request-insights-details').click()
    await browser.refresh()
    await openRequestInsightsPanel(browser)
    await browser.elementByCss('.request-insights-settings-trigger').click()

    await retry(async () => {
      expect(await getSettingsMenuItems()).toEqual([
        { label: 'Pause updates', checked: null },
        { label: 'Internal activity', checked: 'true' },
        { label: 'Verbose traces', checked: 'true' },
      ])
    })
  })

  it('shows Instant Insights without persisting the internal activity setting', async () => {
    await patchRequestInsightsConfig({ showInternal: false })
    const browser = await next.browser('/instant-insights')
    shouldResetRequestInsightsConfig = true

    await openRequestInsightsPanel(browser)
    await browser.elementByCss('.request-insights-filter-trigger').click()
    await browser
      .elementByCss(
        '.request-insights-filter-item[data-filter-value="activity:instant-insights"]'
      )
      .click()

    await retry(async () => {
      const internalRowCount = await browser.eval(() => {
        const root = document.querySelector('nextjs-portal')?.shadowRoot
        return (
          root?.querySelectorAll('.request-insights-row[data-internal="true"]')
            .length ?? 0
        )
      })
      const config = JSON.parse(
        await next.readFile('build/dev/cache/next-devtools-config.json')
      )

      expect(internalRowCount).toBeGreaterThan(0)
      expect(config.requestInsights?.showInternal).toBe(false)
    })

    await browser.elementByCss('.request-insights-details').click()
    await browser.elementByCss('.request-insights-settings-trigger').click()

    await retry(async () => {
      const checked = await browser.eval(() => {
        const root = document.querySelector('nextjs-portal')?.shadowRoot
        const item = Array.from(
          root?.querySelectorAll('.request-insights-settings-item') ?? []
        ).find((element) => element.textContent?.includes('Internal activity'))
        return item
          ?.querySelector('.request-insights-settings-checkbox')
          ?.getAttribute('data-checked')
      })

      expect(checked).toBeNull()
    })

    await browser.elementByCss('.request-insights-details').click()
    await browser.elementByCss('.request-insights-filter-trigger').click()
    await browser
      .elementByCss(
        '.request-insights-filter-item[data-filter-value="activity:instant-insights"]'
      )
      .click()

    await retry(async () => {
      const internalRowCount = await browser.eval(() => {
        const root = document.querySelector('nextjs-portal')?.shadowRoot
        return root?.querySelectorAll(
          '.request-insights-row[data-internal="true"]'
        ).length
      })
      expect(internalRowCount).toBe(0)
    })
    const config = JSON.parse(
      await next.readFile('build/dev/cache/next-devtools-config.json')
    )
    expect(config.requestInsights?.showInternal).toBe(false)
  })

  it('filters typed request rows and pauses live updates', async () => {
    const browser = await next.browser('/instant-insights')
    expect((await next.fetch('/api/source?before=pause')).status).toBe(200)

    await openRequestInsightsPanel(browser)
    await browser.elementByCss('.request-insights-filter-trigger').click()
    await browser
      .elementByCss(
        '.request-insights-filter-item[data-filter-value="source:api"]'
      )
      .click()

    await retry(async () => {
      const rowTypes = await browser.eval(() => {
        const root = document.querySelector('nextjs-portal')?.shadowRoot
        return Array.from(
          root?.querySelectorAll('.request-insights-request-type') ?? []
        ).map((type) => type.textContent?.trim())
      })
      expect(rowTypes.length).toBeGreaterThan(0)
      expect(new Set(rowTypes)).toEqual(new Set(['API']))
    })

    await browser.elementByCss('.request-insights-details').click()
    await browser.elementByCss('.request-insights-settings-trigger').click()
    await browser
      .elementByCss('.request-insights-settings-item:has-text("Pause updates")')
      .click()

    const pausedState = await browser.eval(() => {
      const root = document.querySelector('nextjs-portal')?.shadowRoot
      return {
        rowCount: root?.querySelectorAll('.request-insights-row').length ?? 0,
        filterStatus: root?.querySelector('.request-insights-filter-status')
          ?.textContent,
      }
    })
    expect((await next.fetch('/api/source?while=paused')).status).toBe(200)

    await retry(async () => {
      const state = await browser.eval(() => {
        const root = document.querySelector('nextjs-portal')?.shadowRoot
        return {
          paused: root?.querySelector('.request-insights-paused-state')
            ?.textContent,
          rowCount: root?.querySelectorAll('.request-insights-row').length ?? 0,
          filterStatus: root?.querySelector('.request-insights-filter-status')
            ?.textContent,
        }
      })
      expect(state).toEqual({
        paused: 'Paused',
        ...pausedState,
      })
    })

    await browser.elementByCss('.request-insights-details').click()
    await browser.elementByCss('.request-insights-filter-trigger').click()
    expect(
      await browser
        .elementByCss(
          '.request-insights-filter-item[data-filter-value="source:page"]'
        )
        .getAttribute('data-disabled')
    ).toBeNull()
    await browser.elementByCss('.request-insights-filter-reset').click()
    await retry(async () => {
      const rowTypes = await browser.eval(() => {
        const root = document.querySelector('nextjs-portal')?.shadowRoot
        return Array.from(
          root?.querySelectorAll('.request-insights-request-type') ?? []
        ).map((type) => type.textContent?.trim())
      })
      expect(rowTypes.some((type) => type?.startsWith('Page'))).toBe(true)
    })
    await browser.elementByCss('.request-insights-filter-trigger').click()
    await browser
      .elementByCss(
        '.request-insights-filter-item[data-filter-value="source:api"]'
      )
      .click()
    await browser.elementByCss('.request-insights-details').click()
    await browser.elementByCss('.request-insights-settings-trigger').click()
    await browser
      .elementByCss('.request-insights-settings-item:has-text("Pause updates")')
      .click()
    await retry(async () => {
      const state = await browser.eval(() => {
        const root = document.querySelector('nextjs-portal')?.shadowRoot
        return {
          paused: root?.querySelector('.request-insights-paused-state'),
          filterStatus: root?.querySelector('.request-insights-filter-status')
            ?.textContent,
        }
      })
      expect(state.paused).toBeNull()
      expect(state.filterStatus).not.toBe(pausedState.filterStatus)
    })
  })

  it('shows concrete request URLs, route params, and fetch origins', async () => {
    const browser = await next.browser('/products/blue?tab=details')

    await retry(async () => {
      expect(await browser.elementById('product-id').text()).toBe('blue')
    })
    await openRequestInsightsPanel(browser)

    await retry(async () => {
      const selected = await browser.eval(() => {
        const root = document.querySelector('nextjs-portal')?.shadowRoot
        const row = Array.from(
          root?.querySelectorAll<HTMLButtonElement>('.request-insights-row') ??
            []
        ).find((candidate) =>
          candidate.textContent?.includes('/products/blue?query=redacted')
        )
        row?.click()
        return row !== undefined
      })
      expect(selected).toBe(true)
    })

    await retry(async () => {
      const details = await browser.eval(() => {
        const root = document.querySelector('nextjs-portal')?.shadowRoot
        const panel = root?.querySelector('.request-insights-details')
        return {
          text: panel?.textContent ?? '',
          paramsLabel:
            panel?.querySelector('.request-insights-params-trigger')
              ?.textContent ?? '',
          fetchOrigins: Array.from(
            panel?.querySelectorAll('.request-insights-fetch-origin') ?? []
          ).map((element) => element.textContent ?? ''),
          fetchTraceLabels: Array.from(
            panel?.querySelectorAll(
              '.request-insights-span-row[data-kind="fetch"] .request-insights-span-label'
            ) ?? []
          ).map((element) => element.textContent ?? ''),
        }
      })

      expect(details.text).toContain('/products/blue?query=redacted')
      expect(details.text).toContain('Route /products/[id]')
      expect(details.paramsLabel).toBe('Params id')
      expect(details.fetchOrigins).toContain('Same origin')
      expect(
        details.fetchTraceLabels.some((label) => label.includes('Same origin'))
      ).toBe(true)
      expect(details.text).not.toContain('Q2_SECRET_SENTINEL')
    })

    const snapshot = (await next
      .fetch('/_next/development/request-insights')
      .then((response) => response.json())) as { requests: RequestInsight[] }
    const request = snapshot.requests.find(
      (candidate) =>
        candidate.url === '/products/blue?query=redacted' &&
        candidate.kind !== 'instant-insights'
    )
    expect(request?.fetches.length).toBeGreaterThan(0)
    const fetchSpans = request!.spans.filter(
      (span) => span.attributes?.['next.span_type'] === 'AppRender.fetch'
    )
    expect(fetchSpans.length).toBeGreaterThan(0)
    expect(
      fetchSpans.every((fetchSpan) =>
        request!.spans.some((span) => span.spanId === fetchSpan.parentSpanId)
      )
    ).toBe(true)

    const requestHeader = await browser.eval(() => {
      const root = document.querySelector('nextjs-portal')?.shadowRoot
      const copyButton = root?.querySelector<HTMLButtonElement>(
        '.request-insights-summary button'
      )
      return {
        copyButtonCount:
          root?.querySelectorAll('.request-insights-summary button').length ??
          0,
        copyButtonLabel: copyButton?.getAttribute('aria-label') ?? '',
        text:
          root?.querySelector('.request-insights-summary')?.textContent ?? '',
      }
    })
    expect(requestHeader.copyButtonCount).toBe(1)
    expect(requestHeader.copyButtonLabel).toBe('Copy request path')
    expect(requestHeader.text).not.toContain('Request ID')

    await browser.eval(() => {
      const root = document.querySelector('nextjs-portal')?.shadowRoot
      const row = Array.from(
        root?.querySelectorAll<HTMLButtonElement>('.request-insights-row') ?? []
      ).find((candidate) =>
        candidate.textContent?.includes('/products/blue?query=redacted')
      )
      const rect = row?.getBoundingClientRect()
      row?.dispatchEvent(
        new MouseEvent('contextmenu', {
          bubbles: true,
          cancelable: true,
          clientX: rect?.left ?? 0,
          clientY: rect?.top ?? 0,
        })
      )
    })

    await retry(async () => {
      const menu = await browser.eval(() => {
        const root = document.querySelector('nextjs-portal')?.shadowRoot
        const popup = root?.querySelector<HTMLElement>(
          '.request-insights-context-menu'
        )
        const requestIdPreview = popup?.querySelector<HTMLElement>(
          '.request-insights-context-preview code'
        )
        const requestIdStyle = requestIdPreview
          ? getComputedStyle(requestIdPreview)
          : null
        return {
          label: popup?.getAttribute('aria-label') ?? '',
          requestId: requestIdPreview?.textContent?.trim() ?? '',
          requestIdOverflowWrap: requestIdStyle?.overflowWrap ?? '',
          requestIdTitle: requestIdPreview?.title ?? '',
          text: popup?.textContent ?? '',
          width: popup?.getBoundingClientRect().width ?? 0,
        }
      })

      expect(menu.requestId).not.toBe('')
      expect(menu.label).toBe(`Actions for request ${menu.requestId}`)
      expect(menu.requestIdTitle).toBe(menu.requestId)
      expect(menu.requestIdOverflowWrap).toBe('anywhere')
      expect(menu.text).toContain('/products/blue?query=redacted')
      expect(menu.text).toContain('Copy request ID')
      expect(menu.text).toContain('Copy agent prompt')
      expect(menu.text).not.toContain('Copy page-load ID')
      expect(menu.text).not.toContain('Copy request URL')
      expect(menu.text).not.toContain('Copy request JSON')
      expect(menu.width).toBeLessThanOrEqual(260)
    })

    const openedSecondMenu = await browser.eval(() => {
      const root = document.querySelector('nextjs-portal')?.shadowRoot
      const rows = Array.from(
        root?.querySelectorAll<HTMLButtonElement>('.request-insights-row') ?? []
      )
      const row = rows.find(
        (candidate) =>
          !candidate.textContent?.includes('/products/blue?query=redacted')
      )
      const rect = row?.getBoundingClientRect()
      row?.dispatchEvent(
        new MouseEvent('contextmenu', {
          bubbles: true,
          cancelable: true,
          clientX: rect?.left ?? 0,
          clientY: rect?.top ?? 0,
        })
      )
      return row !== undefined
    })
    expect(openedSecondMenu).toBe(true)

    const selectedRequestMenu = await retry(async () => {
      const state = await browser.eval(() => {
        const root = document.querySelector('nextjs-portal')?.shadowRoot
        const popups = root?.querySelectorAll<HTMLElement>(
          '.request-insights-context-menu'
        )
        return {
          popupCount: popups?.length ?? 0,
          popupLabel: popups?.[0]?.getAttribute('aria-label') ?? '',
          selectedRequestId:
            popups?.[0]
              ?.querySelector('.request-insights-context-preview code')
              ?.textContent?.trim() ?? '',
        }
      })

      expect(state.popupCount).toBe(1)
      expect(state.selectedRequestId).not.toBe('')
      expect(state.popupLabel).toBe(
        `Actions for request ${state.selectedRequestId}`
      )
      return state
    })
    const selectedRequestId = selectedRequestMenu.selectedRequestId

    const clickedOutsideMenu = await browser.eval(() => {
      const root = document.querySelector('nextjs-portal')?.shadowRoot
      const backdrop = root?.querySelector<HTMLElement>(
        '.request-insights-context-backdrop'
      )
      backdrop?.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          cancelable: true,
          composed: true,
          pointerType: 'mouse',
        })
      )
      backdrop?.dispatchEvent(
        new MouseEvent('click', {
          bubbles: true,
          cancelable: true,
          composed: true,
        })
      )
      return Boolean(backdrop)
    })
    expect(clickedOutsideMenu).toBe(true)

    await retry(async () => {
      expect(
        await browser.eval(() => {
          const root = document.querySelector('nextjs-portal')?.shadowRoot
          return root?.querySelectorAll('.request-insights-context-menu').length
        })
      ).toBe(0)
    })

    await browser.eval(() => {
      const testWindow = window as typeof window & {
        __requestInsightsCopiedValue?: string
      }
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          writeText: async (value: string) => {
            testWindow.__requestInsightsCopiedValue = value
          },
        },
      })
    })
    const firstSpan = browser
      .locator('nextjs-portal .request-insights-span-row')
      .first()
    await firstSpan.click({ button: 'right' })

    const spanMenu = await retry(async () => {
      const state = await browser.eval(() => {
        const root = document.querySelector('nextjs-portal')?.shadowRoot
        const popup = root?.querySelector<HTMLElement>(
          '.request-insights-context-menu'
        )
        return {
          label: popup?.getAttribute('aria-label') ?? '',
          text: popup?.textContent ?? '',
        }
      })

      expect(state.label).toMatch(/^Actions for span .+/)
      expect(state.text).toContain('Copy span ID')
      expect(state.text).toContain('Copy agent prompt')
      return state
    })
    const spanId = spanMenu.label.slice('Actions for span '.length)

    await browser
      .locator('nextjs-portal .request-insights-context-item')
      .filter({ hasText: 'Copy span ID' })
      .press('Enter')

    await retry(async () => {
      const state = await browser.eval(() => {
        const root = document.querySelector('nextjs-portal')?.shadowRoot
        const testWindow = window as typeof window & {
          __requestInsightsCopiedValue?: string
        }
        return {
          copied: testWindow.__requestInsightsCopiedValue,
          popupCount:
            root?.querySelectorAll('.request-insights-context-menu').length ??
            0,
          inspectorOpen: Boolean(
            root?.querySelector('.request-insights-trace-inspector')
          ),
        }
      })
      expect(state.copied).toBe(spanId)
      expect(state.popupCount).toBe(0)
      expect(state.inspectorOpen).toBe(false)
    })

    await firstSpan.click({ button: 'right' })

    await retry(async () => {
      const clicked = await browser.eval(() => {
        const root = document.querySelector('nextjs-portal')?.shadowRoot
        const copyPrompt = Array.from(
          root?.querySelectorAll<HTMLElement>(
            '.request-insights-context-item'
          ) ?? []
        ).find((item) => item.textContent === 'Copy agent prompt')
        copyPrompt?.click()
        return copyPrompt !== undefined
      })
      expect(clicked).toBe(true)
    })

    await retry(async () => {
      const copied = await browser.eval(() => {
        const testWindow = window as typeof window & {
          __requestInsightsCopiedValue?: string
        }
        return testWindow.__requestInsightsCopiedValue ?? ''
      })
      expect(copied).toContain(selectedRequestId)
      expect(copied).toContain(spanId)
    })

    for (const failure of ['unavailable', 'rejected']) {
      await browser.eval((mode: string) => {
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value:
            mode === 'unavailable'
              ? undefined
              : {
                  writeText: async () => {
                    throw new DOMException(
                      'Permission denied',
                      'NotAllowedError'
                    )
                  },
                },
        })
      }, failure)
      await firstSpan.click({ button: 'right' })
      await browser
        .locator('nextjs-portal .request-insights-context-item')
        .filter({ hasText: 'Copy span ID' })
        .click()
      await retry(async () => {
        const message = await browser
          .elementByCss('.request-insights-copy-error[role="alert"]')
          .text()
        expect(message).toBe(
          failure === 'unavailable'
            ? 'Copy is unavailable. Use HTTPS or localhost.'
            : 'Could not copy. Check browser permissions and try again.'
        )
        expect(
          await browser
            .locator('nextjs-portal .request-insights-context-menu')
            .count()
        ).toBe(0)
      })
    }
  })

  it('shows trace tooltips on hover and clears the preview outside the trace', async () => {
    const browser = await next.browser('/')
    await openRequestInsightsPanel(browser)

    const activeRows = browser.locator(
      'nextjs-portal .request-insights-span-row[data-active="true"]'
    )
    const tooltip = browser.locator(
      'nextjs-portal .request-insights-trace-tooltip'
    )
    await browser
      .locator('nextjs-portal .request-insights-span-row')
      .first()
      .hover()
    await retry(async () => {
      expect(await activeRows.count()).toBe(1)
      expect(await tooltip.isVisible()).toBe(true)
    })

    await browser.locator('nextjs-portal .request-insights-overview').hover()
    await retry(async () => {
      expect(await activeRows.count()).toBe(0)
      expect(await tooltip.isVisible()).toBe(false)
    })

    await browser
      .locator('nextjs-portal .request-insights-span-row')
      .first()
      .hover()
    await retry(async () => {
      expect(await tooltip.isVisible()).toBe(true)
    })
  })

  it('keeps trace inspection anchored while the panel is resized', async () => {
    const browser = await next.browser('/products/blue?tab=details')
    await openRequestInsightsPanel(browser)

    await retry(async () => {
      const selected = await browser.eval(() => {
        const root = document.querySelector('nextjs-portal')?.shadowRoot
        const row = Array.from(
          root?.querySelectorAll<HTMLButtonElement>('.request-insights-row') ??
            []
        ).find((candidate) =>
          candidate.textContent?.includes('/products/blue?query=redacted')
        )
        row?.click()
        return row !== undefined
      })
      expect(selected).toBe(true)
    })

    await browser
      .locator('nextjs-portal .request-insights-span-row')
      .first()
      .hover()
    await browser.locator('nextjs-portal .request-insights-trace-rows').focus()

    const readTraceState = () =>
      browser.eval(() => {
        const root = document.querySelector('nextjs-portal')?.shadowRoot
        const panel = root?.querySelector<HTMLElement>(
          '.request-insights-panel-container'
        )
        const listbox = root?.querySelector<HTMLElement>(
          '.request-insights-trace-rows'
        )
        const activeDescendant = listbox?.getAttribute('aria-activedescendant')
        const activeRow = listbox?.querySelector<HTMLElement>(
          '.request-insights-span-row[data-active="true"]'
        )
        const firstRow = listbox?.querySelector<HTMLElement>(
          '.request-insights-span-row'
        )
        const tooltip = root?.querySelector<HTMLElement>(
          '.request-insights-trace-tooltip'
        )
        const panelRect = panel?.getBoundingClientRect()
        const rowRect = activeRow?.getBoundingClientRect()
        const tooltipRect = tooltip?.getBoundingClientRect()

        return {
          activeDescendant,
          activeRowId: activeRow?.id ?? null,
          activeTraceItemId: activeRow?.dataset.traceItemId ?? null,
          firstRowId: firstRow?.id ?? null,
          activeLabel: activeRow?.getAttribute('aria-label') ?? null,
          focused: root?.activeElement === listbox,
          horizontalOverlap:
            !!rowRect &&
            !!tooltipRect &&
            tooltipRect.right >= rowRect.left &&
            tooltipRect.left <= rowRect.right,
          tooltipLabel: tooltip?.textContent?.trim() ?? null,
          tooltipNearPanel:
            !!panelRect &&
            !!tooltipRect &&
            tooltipRect.right >= panelRect.left - 100 &&
            tooltipRect.left <= panelRect.right + 100 &&
            tooltipRect.bottom >= panelRect.top - 100 &&
            tooltipRect.top <= panelRect.bottom + 100,
          verticalGap:
            rowRect && tooltipRect
              ? Math.min(
                  Math.abs(tooltipRect.bottom - rowRect.top),
                  Math.abs(tooltipRect.top - rowRect.bottom)
                )
              : Number.POSITIVE_INFINITY,
        }
      })

    const expectAnchoredTrace = async (expectedTraceItemId?: string | null) =>
      retry(async () => {
        const state = await readTraceState()
        expect(state.activeDescendant).toEqual(expect.any(String))
        if (expectedTraceItemId !== undefined) {
          expect(state.activeTraceItemId).toBe(expectedTraceItemId)
        }
        expect(state.activeRowId).toBe(state.activeDescendant)
        expect(state.activeLabel).toBe(state.tooltipLabel)
        expect(state.focused).toBe(true)
        expect(state.horizontalOverlap).toBe(true)
        expect(state.tooltipNearPanel).toBe(true)
        expect(state.verticalGap).toBeLessThan(160)
        return state
      })

    const initialState = await expectAnchoredTrace()

    await browser.eval(() => {
      const root = document.querySelector('nextjs-portal')?.shadowRoot
      root
        ?.querySelector<HTMLElement>('.request-insights-trace-rows')
        ?.dispatchEvent(
          new KeyboardEvent('keydown', {
            altKey: true,
            bubbles: true,
            key: 'ArrowDown',
          })
        )
    })
    expect((await readTraceState()).activeTraceItemId).toBe(
      initialState.activeTraceItemId
    )

    await browser.keydown('ArrowDown')
    await browser.keyup('ArrowDown')

    const nextState = await retry(async () => {
      const state = await readTraceState()
      expect(state.activeTraceItemId).not.toBe(initialState.activeTraceItemId)
      return state
    })
    await expectAnchoredTrace(nextState.activeTraceItemId)

    const columnCountAtPanelWidth = async (width: number): Promise<number> => {
      return await browser.eval(`(() => {
        const root = document.querySelector('nextjs-portal').shadowRoot
        const panelContainer = root.querySelector('.dynamic-panel-container')
        panelContainer.style.width = '${width}px'
        const panel = root.querySelector('.request-insights-panel')
        return getComputedStyle(panel).gridTemplateColumns.split(' ').length
      })()`)
    }

    await retry(async () => {
      expect(await columnCountAtPanelWidth(760)).toBe(2)
    })
    await expectAnchoredTrace()
    await retry(async () => {
      expect(await columnCountAtPanelWidth(560)).toBe(1)
    })
    await expectAnchoredTrace()
    await retry(async () => {
      expect(await columnCountAtPanelWidth(760)).toBe(2)
    })
    await expectAnchoredTrace()

    await browser
      .locator('nextjs-portal .request-insights-row[aria-label^="/api/source"]')
      .first()
      .click()

    await retry(async () => {
      const selection = await browser.eval(() => {
        const root = document.querySelector('nextjs-portal')?.shadowRoot
        const row = Array.from(
          root?.querySelectorAll<HTMLButtonElement>('.request-insights-row') ??
            []
        ).find((candidate) => candidate.textContent?.includes('/api/source'))
        return {
          found: row !== undefined,
          selected: row?.dataset.selected,
          title: root
            ?.querySelector<HTMLElement>('.request-insights-title')
            ?.textContent?.trim(),
          activeRowId: root?.querySelector<HTMLElement>(
            '.request-insights-span-row[data-active="true"]'
          )?.id,
          firstRowId: root?.querySelector<HTMLElement>(
            '.request-insights-span-row'
          )?.id,
        }
      })
      expect(selection.found).toBe(true)
      expect(selection.selected).toBe('true')
      expect(selection.title).toBe('/api/source?query=redacted')
      expect(selection.firstRowId).toEqual(expect.any(String))
      expect(selection.activeRowId).toBeUndefined()
    })

    await browser
      .locator('nextjs-portal .request-insights-span-row')
      .first()
      .hover()
    await browser.locator('nextjs-portal .request-insights-trace-rows').focus()

    const switchedState = await expectAnchoredTrace()
    expect(switchedState.activeDescendant).toBe(switchedState.firstRowId)
  })

  it('closes span details without closing Request Insights', async () => {
    const browser = await next.browser('/products/blue?tab=details')
    await openRequestInsightsPanel(browser)
    await retry(async () => {
      const selected = await browser.eval(() => {
        const root = document.querySelector('nextjs-portal')?.shadowRoot
        const row = Array.from(
          root?.querySelectorAll<HTMLButtonElement>('.request-insights-row') ??
            []
        ).find((candidate) =>
          candidate.textContent?.includes('/products/blue?query=redacted')
        )
        row?.click()
        return row !== undefined
      })
      expect(selected).toBe(true)
    })

    const traceRows = browser.locator(
      'nextjs-portal .request-insights-trace-rows'
    )
    await traceRows.focus()
    await traceRows.press('Enter')
    await retry(async () => {
      const text = await browser.eval(
        () =>
          document
            .querySelector('nextjs-portal')
            ?.shadowRoot?.querySelector('.request-insights-trace-inspector')
            ?.textContent ?? ''
      )
      expect(text).toContain('Span ID')
    })

    await traceRows.press('Escape')
    await retry(async () => {
      expect(
        await browser.hasElementByCss(
          'nextjs-portal .request-insights-trace-inspector'
        )
      ).toBe(false)
      expect(
        await browser.hasElementByCss('nextjs-portal .request-insights-panel')
      ).toBe(true)
    })

    await traceRows.press('Enter')
    await browser.waitForElementByCss('.request-insights-trace-inspector')
    const closeButton = browser.locator(
      'nextjs-portal .request-insights-trace-inspector-close'
    )
    await closeButton.focus()
    await closeButton.press('Escape')
    await retry(async () => {
      expect(
        await browser.hasElementByCss(
          'nextjs-portal .request-insights-trace-inspector'
        )
      ).toBe(false)
      expect(
        await browser.hasElementByCss('nextjs-portal .request-insights-panel')
      ).toBe(true)
    })

    await traceRows.press('Enter')
    await browser.waitForElementByCss('.request-insights-trace-inspector')
    await closeButton.click()
    expect(
      await browser.eval(
        () =>
          document.querySelector('nextjs-portal')?.shadowRoot?.activeElement
            ?.className
      )
    ).toContain('request-insights-trace-rows')

    await traceRows.press('Enter')
    await browser.waitForElementByCss('.request-insights-trace-inspector')
    await browser
      .locator('nextjs-portal .request-insights-trace-inspector strong')
      .first()
      .click()
    await browser
      .locator('nextjs-portal .request-insights-trace-inspector')
      .press('Escape')
    await retry(async () => {
      expect(
        await browser.hasElementByCss(
          'nextjs-portal .request-insights-trace-inspector'
        )
      ).toBe(false)
      expect(
        await browser.hasElementByCss('nextjs-portal .request-insights-panel')
      ).toBe(true)
    })
  })

  it('keeps fetch inspector focus when the matching span arrives', async () => {
    let sendUpdate: ((insight: object) => void) | undefined
    const browser = await next.browser('/', {
      beforePageLoad: async (page) => {
        await page.routeWebSocket(/\/_next\/hmr/, (client) => {
          client.connectToServer()
          sendUpdate = (insight) => {
            client.send(
              JSON.stringify({ type: 'requestInsightsUpdate', insight })
            )
          }
        })
      },
    })
    await openRequestInsightsPanel(browser)

    const request = {
      requestId: 'fetch-inspector-request',
      htmlRequestId: 'fetch-inspector-document',
      kind: 'request',
      source: 'page',
      status: 'ok',
      url: '/fetch-inspector',
      route: '/fetch-inspector',
      startTime: 100,
      durationMs: 30,
    }
    expect(sendUpdate).toBeDefined()
    // A fetch metric is recorded before the corresponding span ends.
    sendUpdate!({
      ...request,
      spanOffset: 0,
      fetchOffset: 0,
      spans: [],
      fetches: [
        {
          index: 1,
          url: 'https://example.com/data',
          startTime: 110,
          durationMs: 10,
        },
      ],
    })
    await browser
      .locator('nextjs-portal .request-insights-row')
      .filter({ hasText: '/fetch-inspector' })
      .click()
    await browser
      .locator('nextjs-portal .request-insights-span-row[data-kind="fetch"]')
      .click()
    const closeButton = browser.locator(
      'nextjs-portal .request-insights-trace-inspector-close'
    )
    await closeButton.focus()

    sendUpdate!({
      ...request,
      spanOffset: 0,
      fetchOffset: 1,
      spans: [
        {
          name: 'fetch',
          spanId: 'fetch-span',
          category: 'nextjs',
          startTime: 110,
          durationMs: 10,
          attributes: {
            'next.span_type': 'AppRender.fetch',
            'next.fetch.idx': 1,
          },
        },
      ],
      fetches: [],
    })
    await retry(async () => {
      const state = await browser.eval(() => {
        const root = document.querySelector('nextjs-portal')?.shadowRoot
        const focused = root?.activeElement
        return {
          details: root?.querySelector('.request-insights-trace-inspector')
            ?.textContent,
          closeButtonFocused: focused?.matches(
            '.request-insights-trace-inspector-close'
          ),
        }
      })
      expect(state.details).toContain('fetch-span')
      expect(state.closeButtonFocused).toBe(true)
    })
    // Send Escape without focusing a locator first.
    await browser.keydown('Escape').keyup('Escape')
    expect(
      await browser.hasElementByCss(
        'nextjs-portal .request-insights-trace-inspector'
      )
    ).toBe(false)
    expect(
      await browser.hasElementByCss('nextjs-portal .request-insights-panel')
    ).toBe(true)
  })

  it('classifies an App Route before its handler completes', async () => {
    const existingRequestIds = new Set(
      (
        (await next
          .fetch('/_next/development/request-insights')
          .then((response) => response.json())) as {
          requests: RequestInsight[]
        }
      ).requests.map((request) => request.requestId)
    )
    const waitKey = `active-${Date.now()}`
    const requestPath = `/api/app-stream-lifecycle?wait=${waitKey}`
    const recordedRequestPath = '/api/app-stream-lifecycle?query=redacted'
    const responsePromise = next.fetch(requestPath)

    try {
      await retry(async () => {
        const snapshot = (await next
          .fetch('/_next/development/request-insights')
          .then((response) => response.json())) as {
          requests: RequestInsight[]
        }
        const matchingRequests = snapshot.requests.filter(
          (request) =>
            !existingRequestIds.has(request.requestId) &&
            request.url === recordedRequestPath &&
            request.kind !== 'instant-insights'
        )

        expect(matchingRequests).toHaveLength(1)
        expect(matchingRequests[0]).toEqual(
          expect.objectContaining({
            source: 'app-route',
            proxyStatus: 'matched',
          })
        )
        expect(matchingRequests[0].completedAt).toBeUndefined()
      }, 30_000)
    } finally {
      await retry(async () => {
        const release = await next.fetch(
          `/api/app-stream-lifecycle?release=${waitKey}`,
          { method: 'POST' }
        )
        expect(release.status).toBe(204)
      }, 30_000)
    }

    const response = await responsePromise
    expect(response.status).toBe(202)
    expect(await response.text()).toContain('finished')

    await retry(async () => {
      const snapshot = (await next
        .fetch('/_next/development/request-insights')
        .then((insightsResponse) => insightsResponse.json())) as {
        requests: RequestInsight[]
      }
      const matchingRequests = snapshot.requests.filter(
        (request) =>
          !existingRequestIds.has(request.requestId) &&
          request.url === recordedRequestPath &&
          request.kind !== 'instant-insights' &&
          request.spans.some(
            (span) => span.attributes?.['http.method'] === 'GET'
          )
      )

      expect(matchingRequests).toHaveLength(1)
      expect(matchingRequests[0].completedAt).toEqual(expect.any(Number))
      expect(
        matchingRequests[0].spans.map(
          (span) => span.attributes?.['next.span_type']
        )
      ).toEqual(
        expect.arrayContaining([
          'Middleware.execute',
          'BaseServer.handleRequest',
          'AppRouteRouteHandlers.runHandler',
        ])
      )
    })
  })

  it('classifies a Page after proxy completes', async () => {
    const existingRequestIds = new Set(
      (
        (await next
          .fetch('/_next/development/request-insights')
          .then((response) => response.json())) as {
          requests: RequestInsight[]
        }
      ).requests.map((request) => request.requestId)
    )
    const requestPath = `/api/proxied-page?run=${Date.now()}`
    const recordedRequestPath = '/api/proxied-page?query=redacted'
    const response = await next.fetch(requestPath)
    expect(response.status).toBe(200)
    expect(await response.text()).toContain('proxied page')

    await retry(async () => {
      const snapshot = (await next
        .fetch('/_next/development/request-insights')
        .then((insightsResponse) => insightsResponse.json())) as {
        requests: RequestInsight[]
      }
      const matchingRequests = snapshot.requests.filter(
        (request) =>
          !existingRequestIds.has(request.requestId) &&
          request.url === recordedRequestPath &&
          request.kind !== 'instant-insights'
      )

      expect(matchingRequests).toHaveLength(1)
      expect(matchingRequests[0]).toEqual(
        expect.objectContaining({
          source: 'page',
          proxyStatus: 'matched',
        })
      )
      expect(
        matchingRequests[0].spans.map(
          (span) => span.attributes?.['next.span_type']
        )
      ).toEqual(
        expect.arrayContaining([
          'Middleware.execute',
          'BaseServer.handleRequest',
          'AppRender.getBodyResult',
        ])
      )
    })
  })

  it('uses the development endpoint and reports truncated output', async () => {
    const { result, requestedPaths } = await runWithResponse(
      {
        requests: [
          createRequest(1),
          createRequest(2),
          { ...createRequest(3, 7), kind: 'instant-insights' },
        ],
      },
      ['list', '--limit', '1']
    )

    expect(result.code).toBe(0)
    expect(requestedPaths).toEqual(['/_next/development/request-insights'])
    expect(result.stdout).toContain(
      'Showing 1 of 3 retained requests (newest first).'
    )
    expect(result.stdout).toContain('/route-3')
    expect(result.stdout).toContain('Instant Insights · /route-3')
    expect(result.stdout).toContain('kind instant-insights')
    expect(result.stdout).not.toContain('/route-2')
    expect(result.stdout).toContain('showing first 5 of 7 fetches')
    expect(result.stdout).toContain('https://example.com/fetch-4')
    expect(result.stdout).not.toContain('https://example.com/fetch-5')
  })

  it('inspects one request by ID or prefix', async () => {
    const request = {
      ...createRequest(1),
      requestId: 'request-12345678',
      durationMs: 3500,
      spans: [
        {
          name: 'slow metadata fetch',
          startTime: 101,
          durationMs: 3400,
          spanId: 'span-2',
          parentSpanId: 'span-1',
        },
      ],
      fetches: [
        {
          startTime: 101,
          durationMs: 3400,
          statusCode: 200,
          cacheStatus: 'skip',
          cacheReason: 'cache: no-store',
          method: 'GET',
          url: 'https://example.com/metadata',
        },
      ],
    } satisfies RequestInsight

    const { result } = await runWithResponse({ requests: [request] }, [
      'get',
      'request-',
    ])

    expect(result.code).toBe(0)
    expect(result.stdout).toContain('request request-12345678')
    expect(result.stdout).toContain('+100 ms 3.40 s slow metadata fetch')
    expect(result.stdout).toContain('span span-2 parent span-1')
    expect(result.stdout).toContain(
      '+100 ms 3.40 s 200 skip (cache: no-store) GET https://example.com/metadata'
    )

    const json = await runWithResponse(
      { requests: [createRequest(1), request] },
      ['get', 'request-12345678', '--json']
    )
    expect(JSON.parse(json.result.stdout)).toEqual({
      request,
      instantInsights: [],
    })
  })

  it('lists bounded summaries matching a route template or URL pathname', async () => {
    const templateMatch = {
      ...createRequest(1),
      route: '/products/[slug]',
      url: '/products/red?query=redacted',
    }
    const urlMatch = {
      ...createRequest(2),
      route: '/rewritten/[slug]',
      url: '/products/blue?query=redacted',
    }

    const legacy = await runWithResponse({ requests: [templateMatch] }, [
      '--json',
    ])
    expect(legacy.result.code).toBe(0)
    expect(JSON.parse(legacy.result.stdout)).toEqual({
      requests: [templateMatch],
    })

    // Also matches the template, so `--limit 1` has to drop it.
    const olderTemplateMatch = {
      ...createRequest(4),
      route: '/products/[slug]',
      url: '/products/green?query=redacted',
    }

    const byTemplate = await runWithResponse(
      {
        requests: [
          olderTemplateMatch,
          templateMatch,
          urlMatch,
          createRequest(3),
        ],
      },
      ['list', '--route', '/products/[slug]', '--limit', '1', '--json']
    )
    const templateRequests = JSON.parse(byTemplate.result.stdout).requests
    expect(templateRequests).toEqual([
      expect.objectContaining({ requestId: templateMatch.requestId }),
    ])

    const byUrl = await runWithResponse(
      { requests: [templateMatch, urlMatch, createRequest(3)] },
      ['list', '--route', '/products/blue', '--json']
    )
    expect(JSON.parse(byUrl.result.stdout).requests).toEqual([
      expect.objectContaining({
        requestId: urlMatch.requestId,
        url: '/products/blue?query=redacted',
      }),
    ])
  })

  it.each([
    {
      id: 'missing',
      message: 'No retained request matches "missing".',
    },
    {
      id: 'request-',
      message: 'Request ID prefix "request-" is ambiguous (2 matches).',
    },
  ])('rejects an unavailable request ID: $id', async ({ id, message }) => {
    const { result } = await runWithResponse(
      { requests: [createRequest(1), createRequest(2)] },
      ['get', id]
    )

    expect(result.code).toBe(1)
    expect(result.stderr).toContain(message)
  })

  it('returns a request with its Instant Insights validation renders', async () => {
    const request = createRequest(1)
    const instantInsights = {
      ...createRequest(2),
      requestId: 'validation-1',
      parentRequestId: request.requestId,
      kind: 'instant-insights',
      route: '/instant',
    } satisfies RequestInsight
    const body = { requests: [request, instantInsights] }

    const byParent = await runWithResponse(body, [
      'get',
      request.requestId,
      '--json',
    ])
    expect(byParent.result.code).toBe(0)
    expect(JSON.parse(byParent.result.stdout)).toEqual({
      request,
      instantInsights: [instantInsights],
    })

    const text = await runWithResponse(body, ['get', request.requestId])
    expect(text.result.stdout).toContain('Instant Insights validation:')
    expect(text.result.stdout).toContain(`request ${instantInsights.requestId}`)

    const byId = await runWithResponse(body, [
      'get',
      instantInsights.requestId,
      '--json',
    ])
    expect(JSON.parse(byId.result.stdout)).toEqual({
      request: instantInsights,
      instantInsights: [],
    })

    const listed = await runWithResponse(body, ['list', '--json'])
    expect(JSON.parse(listed.result.stdout).requests).toContainEqual(
      expect.objectContaining({
        requestId: instantInsights.requestId,
        parentRequestId: request.requestId,
      })
    )

    // The page request completes, and is evicted, before its validation render.
    const evicted = await runWithResponse({ requests: [instantInsights] }, [
      'get',
      request.requestId,
      '--json',
    ])
    expect(evicted.result.code).toBe(0)
    expect(JSON.parse(evicted.result.stdout)).toEqual({
      request: null,
      instantInsights: [instantInsights],
    })

    const evictedText = await runWithResponse({ requests: [instantInsights] }, [
      'get',
      request.requestId,
    ])
    expect(evictedText.result.stdout).toContain(
      `Request ${request.requestId} is no longer retained.`
    )
  })

  it('prints overlapping validation renders and ambiguity candidates by their own IDs', async () => {
    const first = {
      ...createRequest(1),
      requestId: 'TDKQ5iNL-first',
      startTime: 100,
      durationMs: 50,
    }
    const second = {
      ...createRequest(2),
      requestId: 'TDKQ5iNL-second',
      parentRequestId: first.requestId,
      kind: 'instant-insights' as const,
      startTime: 125,
      durationMs: 50,
    }
    const inspected = await runWithResponse({ requests: [first, second] }, [
      'get',
      first.requestId,
    ])
    expect(inspected.result.stdout).toContain(
      `25 ms instant-insights ${second.requestId}`
    )

    const ambiguous = await runWithResponse({ requests: [first, second] }, [
      'get',
      'TDKQ5iNL',
    ])
    expect(ambiguous.result.code).toBe(1)
    expect(ambiguous.result.stderr).toContain(first.requestId)
    expect(ambiguous.result.stderr).toContain(second.requestId)

    const retained = { ...createRequest(3), requestId: 'TDKQ5iNL-third' }
    const withEvicted = await runWithResponse(
      { requests: [{ ...second, requestId: 'validation' }, retained] },
      ['get', 'TDKQ5iNL']
    )
    expect(withEvicted.result.code).toBe(1)
    expect(withEvicted.result.stderr).toContain(retained.requestId)
    expect(withEvicted.result.stderr).toContain(`${first.requestId} (evicted)`)
  })

  it.each(['localhost:3000', 'https://[', 'ftp://localhost:3000'])(
    'rejects invalid dev server URL %s',
    async (url) => {
      const result = await next.runCommand([
        'experimental-request-insights',
        'list',
        '--url',
        url,
      ])

      expect(result.code).toBe(1)
      expect(result.stderr).toContain(
        `Invalid dev server URL "${url}". Pass a valid HTTP or HTTPS URL.`
      )
    }
  )

  it.each([
    { body: { requests: null }, args: ['list', '--json'] },
    { body: { requests: [{ fetches: null }] }, args: ['list'] },
  ])('rejects malformed responses', async ({ body, args }) => {
    const { result } = await runWithResponse(body, args)

    expect(result.code).toBe(1)
    expect(result.stderr).toContain(
      'expected requests and fetches to be arrays'
    )
  })
})
