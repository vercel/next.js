import { nextTestSetup } from 'e2e-utils'
import { retry, waitForNoRedbox } from 'next-test-utils'
import type { Page } from 'playwright'
import { openRequestInsightsPanel } from './request-insights-panel-utils'
import type { RequestInsight } from './request-insights.types'

describe('request insights', () => {
  const { next, isTurbopack } = nextTestSetup({
    files: __dirname,
  })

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
})
