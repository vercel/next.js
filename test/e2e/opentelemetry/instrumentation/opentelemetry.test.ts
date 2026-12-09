import { isNextDev, isNextStart } from 'e2e-utils'
import type { RequestInsightsSnapshot } from 'next/dist/shared/lib/request-insights'
import { retry } from 'next-test-utils'
import { createTestDataServer } from 'test-data-service/writer'
import { createTestLog } from 'test-log'
import { NEXT_RSC_UNION_QUERY } from 'next/dist/client/components/app-router-headers'
import type { Collector } from './collector'
import type { SavedSpan } from './constants'
import {
  EXTERNAL,
  expectTrace,
  setupOpenTelemetry,
} from '../instrumentation-test-utils'

describe.each(
  [
    { name: 'default' },
    isNextStart && {
      name: 'direct entrypoints',
      useDirectEntrypointHandler: true,
    },
  ].filter(Boolean)
)('opentelemetry - $name', ({ useDirectEntrypointHandler }) => {
  const {
    next: { next, skipped, isNextDev },
    getCollector,
  } = setupOpenTelemetry({
    useDirectEntrypointHandler,
    useNodeMiddleware: false,
  })

  if (skipped) {
    return
  }

  let connectedCollector: Collector

  async function expectAppRouteTrace(pathname: string) {
    expect((await next.fetch(pathname)).status).toBe(200)
    await expectTrace(getCollector(), [
      {
        name: 'GET /api/app/[param]/data',
        attributes: {
          'http.target': pathname,
          'next.span_type': 'BaseServer.handleRequest',
        },
      },
    ])
  }

  it('collects a trace before the per-test reset', async () => {
    connectedCollector = getCollector()
    await expectAppRouteTrace('/api/app/param/data')
  })

  it('keeps the collector connected across per-test resets', async () => {
    expect(getCollector()).toBe(connectedCollector)
    expect(getCollector().getSpans()).toEqual([])
    await expectAppRouteTrace('/api/app/param/data')
  })

  it('closes collector connections after each export', async () => {
    const response = await fetch(`http://localhost:${getCollector().port}`, {
      method: 'POST',
      body: '[]',
    })

    expect(response.status).toBe(202)
    expect(response.headers.get('connection')).toBe('close')
  })

  // The custom entrypoint server has an explicit route table and does not
  // include this streamed page.
  if (!useDirectEntrypointHandler) {
    describe('client component loading across streamed renders', () => {
      const pendingGates = new Map<string, () => void>()
      const gateServer = createTestDataServer((id, response) => {
        pendingGates.set(id, () => response.resolve())
        gateArrivals.log(id)
      })
      let gateArrivals = createTestLog()
      let traceNumber = 0

      function newTraceId() {
        return (++traceNumber).toString(16).padStart(32, '0')
      }

      function traceparent(traceId: string) {
        return `00-${traceId}-${'1'.repeat(16)}-01`
      }

      beforeAll(() => {
        gateServer.listen(Number(next.env.TEST_CLIENT_COMPONENT_GATE_PORT))
      })
      beforeEach(() => {
        gateArrivals = createTestLog()
      })
      afterEach(() => {
        for (const release of pendingGates.values()) release()
        pendingGates.clear()
      })
      afterAll(() => gateServer.close())

      function releaseGate(id: string) {
        const gate = pendingGates.get(id)
        expect(gate).toBeDefined()
        pendingGates.delete(id)
        gate!()
      }

      async function openPage({
        id,
        traceId,
        extra = false,
      }: {
        id: string
        traceId: string
        extra?: boolean
      }) {
        // The gate timeout starts after response headers arrive so it excludes
        // dev compilation.
        const response = await next.fetch(
          `/app/test/client-component-loading?id=${id}${extra ? '&variant=extra' : ''}`,
          { headers: { traceparent: traceparent(traceId) } }
        )
        expect(response.status).toBe(200)
        await gateArrivals.waitFor([id])
        return response
      }

      async function finishPage(response: Response, extra = false) {
        const html = await response.text()
        expect(html).toContain('<span id="early-client">')
        expect(html).toContain('<span id="late-client">')
        if (extra) expect(html).toContain('<span id="extra-late-client">')
      }

      function loadingSpans(traceId: string): SavedSpan[] {
        return getCollector()
          .getSpans()
          .filter(
            (span) =>
              span.traceId === traceId &&
              span.attributes?.['next.span_type'] ===
                'NextNodeServer.clientComponentLoading'
          )
      }

      async function expectNoLoadingSpanWhileBlocked(traceId: string) {
        // Flush in-flight exports before making a negative assertion.
        const response = await next.fetch(
          '/api/app/test/client-component-flush',
          { method: 'POST' }
        )
        expect(response.status).toBe(204)
        expect(loadingSpans(traceId)).toEqual([])
      }

      async function loadCount(traceId: string): Promise<number> {
        return retry(() => {
          const spans = loadingSpans(traceId)
          expect(spans).toHaveLength(1)
          const requestSpans = getCollector()
            .getSpans()
            .filter(
              (span) =>
                span.traceId === traceId &&
                span.attributes?.['next.span_type'] ===
                  'BaseServer.handleRequest'
            )
          expect(requestSpans).toHaveLength(1)
          expect(spans[0].parentId).toBe(requestSpans[0].id)
          const count = spans[0].attributes?.[
            'next.clientComponentLoadCount'
          ] as number
          expect(count).toBeGreaterThan(0)
          return count
        })
      }

      async function renderBaseline(extra: boolean): Promise<number> {
        const traceId = newTraceId()
        const id = `baseline-${traceId}`
        const response = await openPage({ id, traceId, extra })
        releaseGate(id)
        await finishPage(response, extra)
        return loadCount(traceId)
      }

      it.each(['a', 'b'] as const)(
        'keeps overlapping render metrics when %s finishes first',
        async (finishFirst) => {
          // Warm both module sets before measuring the sequential baselines.
          await renderBaseline(false)
          await renderBaseline(true)
          const normalCount = await renderBaseline(false)
          const extraCount = await renderBaseline(true)
          expect(extraCount).toBeGreaterThan(normalCount)

          const traceA = newTraceId()
          const traceB = newTraceId()
          const responseA = await openPage({ id: 'a', traceId: traceA })
          const responseB = await openPage({
            id: 'b',
            traceId: traceB,
            extra: true,
          })
          await expectNoLoadingSpanWhileBlocked(traceA)
          await expectNoLoadingSpanWhileBlocked(traceB)

          const requests = {
            a: {
              id: 'a',
              response: responseA,
              traceId: traceA,
              count: normalCount,
              extra: false,
            },
            b: {
              id: 'b',
              response: responseB,
              traceId: traceB,
              count: extraCount,
              extra: true,
            },
          }
          const first = requests[finishFirst]
          const second = requests[finishFirst === 'a' ? 'b' : 'a']

          releaseGate(first.id)
          await finishPage(first.response, first.extra)
          expect(await loadCount(first.traceId)).toBe(first.count)

          expect(pendingGates.has(second.id)).toBe(true)
          await expectNoLoadingSpanWhileBlocked(second.traceId)
          releaseGate(second.id)
          await finishPage(second.response, second.extra)
          expect(await loadCount(second.traceId)).toBe(second.count)
        }
      )

      const actionPath = '/app/test/client-component-action'

      async function getActionPage(traceId: string) {
        const $ = await next.render$(actionPath, undefined, {
          headers: { traceparent: traceparent(traceId) },
        })
        expect($('#action-result').text()).toBe('none')
        return { $, count: await loadCount(traceId) }
      }

      it('reports HTML loading after a form POST and leaves the next GET unchanged', async () => {
        await getActionPage(newTraceId())
        const { $, count: baseline } = await getActionPage(newTraceId())
        const form = $('form').first()
        expect(form.length).toBe(1)
        const formData = new FormData()
        form.find('input[type="hidden"]').each((_, input) => {
          const name = $(input).attr('name')
          if (name) formData.append(name, $(input).attr('value') ?? '')
        })
        formData.set('marker', 'action-completed')

        const actionTrace = newTraceId()
        const response = await next.fetch(actionPath, {
          method: 'POST',
          headers: {
            traceparent: traceparent(actionTrace),
            origin: new URL(next.url).origin,
          },
          body: formData,
        })
        expect(response.status).toBe(200)
        expect(await response.text()).toContain(
          '<p id="action-result">action-completed</p>'
        )
        await retry(() => {
          expect(
            getCollector()
              .getSpans()
              .filter(
                (span) =>
                  span.traceId === actionTrace &&
                  span.name === 'test.serverActionCompleted'
              )
          ).toHaveLength(1)
        })
        await loadCount(actionTrace)

        const { count: nextGetCount } = await getActionPage(newTraceId())
        expect(nextGetCount).toBe(baseline)
      })

      it('does not report HTML loading metrics for an enhanced Server Action', async () => {
        const browser = await next.browser(actionPath)
        expect(await browser.elementByCss('#action-result').text()).toBe('none')

        // Flush the initial document's metrics before measuring the action.
        const flush = async () => {
          const response = await next.fetch(
            '/api/app/test/client-component-flush',
            { method: 'POST' }
          )
          expect(response.status).toBe(204)
        }
        await flush()
        getCollector().reset()

        await browser.elementByCss('button[type="submit"]').click()
        await retry(async () => {
          expect(await browser.elementByCss('#action-result').text()).toBe(
            'action-completed'
          )
        })
        await flush()
        const actionRequest = await retry(() => {
          const requests = getCollector()
            .getSpans()
            .filter(
              (span) =>
                span.attributes?.['http.method'] === 'POST' &&
                span.attributes?.['http.target'] === actionPath &&
                span.attributes?.['next.span_type'] ===
                  'BaseServer.handleRequest'
            )
          expect(requests).toHaveLength(1)
          return requests[0]
        })
        await retry(() => {
          expect(
            getCollector()
              .getSpans()
              .filter(
                (span) =>
                  span.traceId === actionRequest.traceId &&
                  span.name === 'test.serverActionCompleted'
              )
          ).toHaveLength(1)
        })
        expect(loadingSpans(actionRequest.traceId)).toEqual([])
      })

      it('reports HTML loading before unused delayed Flight content finishes', async () => {
        const traceId = newTraceId()
        const id = `html-boundary-${traceId}`
        const responsePromise = next.fetch(
          `/app/test/client-component-html-boundary?id=${id}`,
          { headers: { traceparent: traceparent(traceId) } }
        )
        await gateArrivals.waitFor([id])
        const response = await responsePromise
        expect(response.status).toBe(200)

        const flush = async () => {
          const result = await next.fetch(
            '/api/app/test/client-component-flush',
            { method: 'POST' }
          )
          expect(result.status).toBe(204)
        }
        await flush()

        let html: string
        let earlySpan: SavedSpan | undefined
        try {
          // The closed panel lets HTML finish even though its unused Flight
          // child remains behind the gate.
          await retry(() => {
            const renderSpans = getCollector()
              .getSpans()
              .filter(
                (span) =>
                  span.traceId === traceId &&
                  span.attributes?.['next.span_type'] ===
                    'AppRender.getBodyResult'
              )
            expect(renderSpans).toHaveLength(1)
            const spans = loadingSpans(traceId)
            expect(spans).toHaveLength(1)
            earlySpan = spans[0]
          })
          expect(pendingGates.has(id)).toBe(true)
        } finally {
          releaseGate(id)
          html = await response.text()
        }

        expect(html).toContain('id="closed-panel"')
        expect(html).toContain('closed')
        expect(html).not.toContain('id="unused-client"')
        expect(earlySpan).toBeDefined()
        await flush()
        expect(loadingSpans(traceId)).toEqual([earlySpan])
      })

      it('includes async client module evaluation in HTML loading duration', async () => {
        const measurePath = '/api/app/test/client-component-measure'
        const reset = await next.fetch(measurePath, { method: 'DELETE' })
        expect(reset.status).toBe(204)

        const response = await next.fetch('/app/test/slow-async-client', {
          headers: { traceparent: traceparent(newTraceId()) },
        })
        expect(response.status).toBe(200)
        expect(await response.text()).toContain(
          '<span id="slow-async-client">async client component</span>'
        )

        const measurements = await next.fetch(measurePath)
        expect(measurements.status).toBe(200)
        const durations = (await measurements.json()) as number[]
        expect(durations).toHaveLength(1)
        expect(durations[0]).toBeGreaterThan(1_000)
      })
    })
  }

  // Edge runtime is currently not implemented in custom-entrypoint-server.ts
  const itEdge = useDirectEntrypointHandler ? it.skip : it

  for (const env of [
    {
      name: 'root context',
      fetchInit: undefined,
      span: {
        traceId: '[trace-id]',
        rootParentId: undefined,
      },
    },
    {
      name: 'incoming context propagation',
      fetchInit: {
        headers: {
          traceparent: `00-${EXTERNAL.traceId}-${EXTERNAL.spanId}-01`,
        },
      },
      span: {
        traceId: EXTERNAL.traceId,
        rootParentId: EXTERNAL.spanId,
      },
    },
  ]) {
    ;(process.env.__NEXT_CACHE_COMPONENTS ? describe.skip : describe)(
      env.name,
      () => {
        describe('app router', () => {
          it('should handle RSC with fetch', async () => {
            await next.fetch('/app/param/rsc-fetch', env.fetchInit)

            await expectTrace(getCollector(), [
              {
                name: 'GET /app/[param]/rsc-fetch',
                attributes: {
                  'http.method': 'GET',
                  'http.route': '/app/[param]/rsc-fetch',
                  'http.status_code': 200,
                  'http.target': '/app/param/rsc-fetch',
                  'next.route': '/app/[param]/rsc-fetch',
                  'next.rsc': false,
                  'next.span_name': 'GET /app/[param]/rsc-fetch',
                  'next.span_type': 'BaseServer.handleRequest',
                },
                kind: 1,
                status: { code: 0 },
                traceId: env.span.traceId,
                parentId: env.span.rootParentId,
                spans: [
                  {
                    attributes: {
                      'next.clientComponentLoadCount': isNextDev ? 8 : 7,
                      'next.span_type': 'NextNodeServer.clientComponentLoading',
                    },
                    kind: 0,
                    name: 'NextNodeServer.clientComponentLoading',
                    status: { code: 0 },
                  },
                  {
                    name: 'render route (app) /app/[param]/rsc-fetch',
                    attributes: {
                      'next.route': '/app/[param]/rsc-fetch',
                      'next.span_name':
                        'render route (app) /app/[param]/rsc-fetch',
                      'next.span_type': 'AppRender.getBodyResult',
                    },
                    kind: 0,
                    status: { code: 0 },
                    spans: [
                      {
                        name: 'build component tree',
                        attributes: {
                          'next.span_name': 'build component tree',
                          'next.span_type':
                            'NextNodeServer.createComponentTree',
                        },
                        kind: 0,
                        status: { code: 0 },
                        spans: [
                          {
                            name: 'resolve segment modules',
                            attributes: {
                              'next.segment': '__PAGE__',
                              'next.span_name': 'resolve segment modules',
                              'next.span_type':
                                'NextNodeServer.getLayoutOrPageModule',
                            },
                            kind: 0,
                            status: { code: 0 },
                          },
                          {
                            name: 'resolve segment modules',
                            attributes: {
                              'next.segment': '[param]',
                              'next.span_name': 'resolve segment modules',
                              'next.span_type':
                                'NextNodeServer.getLayoutOrPageModule',
                            },
                            kind: 0,
                            status: { code: 0 },
                          },
                        ],
                      },
                      {
                        name: 'fetch GET https://example.vercel.sh/',
                        attributes: {
                          'http.method': 'GET',
                          'http.url': 'https://example.vercel.sh/',
                          'net.peer.name': 'example.vercel.sh',
                          'next.span_name':
                            'fetch GET https://example.vercel.sh/',
                          'next.span_type': 'AppRender.fetch',
                        },
                        kind: 2,
                        status: { code: 0 },
                      },
                      {
                        name: 'generateMetadata /app/[param]/layout',
                        attributes: {
                          'next.page': '/app/[param]/layout',
                          'next.span_name':
                            'generateMetadata /app/[param]/layout',
                          'next.span_type': 'ResolveMetadata.generateMetadata',
                        },
                        kind: 0,
                        status: { code: 0 },
                      },
                      {
                        name: 'generateMetadata /app/[param]/rsc-fetch/page',
                        attributes: {
                          'next.page': '/app/[param]/rsc-fetch/page',
                          'next.span_name':
                            'generateMetadata /app/[param]/rsc-fetch/page',
                          'next.span_type': 'ResolveMetadata.generateMetadata',
                        },
                        kind: 0,
                        status: { code: 0 },
                      },
                      {
                        name: 'start response',
                        attributes: {
                          'next.span_name': 'start response',
                          'next.span_type': 'NextNodeServer.startResponse',
                        },
                        kind: 0,
                        status: { code: 0 },
                      },
                    ],
                  },
                  ...(useDirectEntrypointHandler
                    ? []
                    : [
                        {
                          name: 'resolve page components',
                          attributes: {
                            'next.route': '/app/[param]/rsc-fetch',
                            'next.span_name': 'resolve page components',
                            'next.span_type':
                              'NextNodeServer.findPageComponents',
                          },
                          kind: 0,
                          status: { code: 0 },
                        },
                      ]),
                ],
              },
            ])
          })

          it('should propagate custom context without span', async () => {
            await next.fetch('/app/param/rsc-fetch', {
              ...env.fetchInit,
              headers: { ...env.fetchInit?.headers, 'x-custom': 'custom1' },
            })

            await expectTrace(getCollector(), [
              {
                name: 'GET /app/[param]/rsc-fetch',
                attributes: {
                  custom: 'custom1',
                },
              },
            ])
          })

          itEdge('should handle RSC with fetch on edge', async () => {
            await next.fetch('/app/param/rsc-fetch/edge', env.fetchInit)

            await expectTrace(
              getCollector(),
              [
                {
                  traceId: env.span.traceId,
                  parentId: env.span.rootParentId,
                  runtime: 'edge',
                  name: 'GET /app/[param]/rsc-fetch/edge',
                  kind: 1,
                  attributes: {
                    'next.span_name': 'GET /app/[param]/rsc-fetch/edge',
                    'next.span_type': 'BaseServer.handleRequest',
                    'http.method': 'GET',
                    'http.target': '/app/param/rsc-fetch/edge?param=param',
                    'http.status_code': 200,
                    'next.route': '/app/[param]/rsc-fetch/edge',
                    'http.route': '/app/[param]/rsc-fetch/edge',
                  },
                  status: { code: 0 },
                  spans: [
                    {
                      name: 'render route (app) /app/[param]/rsc-fetch/edge',
                      kind: 0,
                      attributes: {
                        'next.span_name':
                          'render route (app) /app/[param]/rsc-fetch/edge',
                        'next.span_type': 'AppRender.getBodyResult',
                        'next.route': '/app/[param]/rsc-fetch/edge',
                      },
                      status: { code: 0 },
                      spans: [
                        {
                          name: 'build component tree',
                          kind: 0,
                          attributes: {
                            'next.span_name': 'build component tree',
                            'next.span_type':
                              'NextNodeServer.createComponentTree',
                          },
                          status: { code: 0 },
                          spans: [
                            {
                              name: 'resolve segment modules',
                              kind: 0,
                              attributes: {
                                'next.span_name': 'resolve segment modules',
                                'next.span_type':
                                  'NextNodeServer.getLayoutOrPageModule',
                                'next.segment': '__PAGE__',
                              },
                              status: { code: 0 },
                            },
                            {
                              name: 'resolve segment modules',
                              kind: 0,
                              attributes: {
                                'next.span_name': 'resolve segment modules',
                                'next.span_type':
                                  'NextNodeServer.getLayoutOrPageModule',
                                'next.segment': '[param]',
                              },
                              status: { code: 0 },
                            },
                          ],
                        },
                        {
                          name: 'fetch GET https://example.vercel.sh/',
                          kind: 2,
                          attributes: {
                            'next.span_name':
                              'fetch GET https://example.vercel.sh/',
                            'next.span_type': 'AppRender.fetch',
                            'http.url': 'https://example.vercel.sh/',
                            'http.method': 'GET',
                            'net.peer.name': 'example.vercel.sh',
                          },
                          status: { code: 0 },
                        },
                        {
                          name: 'generateMetadata /app/[param]/layout',
                          kind: 0,
                          attributes: {
                            'next.span_name':
                              'generateMetadata /app/[param]/layout',
                            'next.span_type':
                              'ResolveMetadata.generateMetadata',
                            'next.page': '/app/[param]/layout',
                          },
                          status: { code: 0 },
                        },
                        {
                          name: 'generateMetadata /app/[param]/rsc-fetch/edge/page',
                          kind: 0,
                          attributes: {
                            'next.span_name':
                              'generateMetadata /app/[param]/rsc-fetch/edge/page',
                            'next.span_type':
                              'ResolveMetadata.generateMetadata',
                            'next.page': '/app/[param]/rsc-fetch/edge/page',
                          },
                          status: { code: 0 },
                        },
                      ],
                    },
                  ],
                },
              ],
              true
            )
          })

          it('should handle RSC with fetch in RSC mode', async () => {
            await next.fetch(`/app/param/rsc-fetch?${NEXT_RSC_UNION_QUERY}`, {
              ...env.fetchInit,
              headers: {
                ...env.fetchInit?.headers,
                Rsc: '1',
              },
            })

            await expectTrace(getCollector(), [
              {
                runtime: 'nodejs',
                traceId: env.span.traceId,
                parentId: env.span.rootParentId,
                name: 'RSC GET /app/[param]/rsc-fetch',
                attributes: {
                  'http.method': 'GET',
                  'http.route': '/app/[param]/rsc-fetch',
                  'http.status_code': 200,
                  'http.target': `/app/param/rsc-fetch?${NEXT_RSC_UNION_QUERY}`,
                  'next.route': '/app/[param]/rsc-fetch',
                  'next.rsc': true,
                  'next.span_name': 'RSC GET /app/[param]/rsc-fetch',
                  'next.span_type': 'BaseServer.handleRequest',
                },
                kind: 1,
                status: { code: 0 },
              },
            ])
          })

          if (env.name === 'root context' && !useDirectEntrypointHandler) {
            it.each(['/api/app/param/data', '/pages/param/getServerSideProps'])(
              'should trace route module loading for %s',
              async (pathname) => {
                await next.fetch(pathname)

                await retry(async () => {
                  const spans = getCollector().getSpans()
                  const rootSpan = spans.find(
                    (span) =>
                      span.attributes?.['next.span_type'] ===
                        'BaseServer.handleRequest' &&
                      span.attributes?.['http.target'] === pathname
                  )
                  const loadSpans = spans.filter(
                    (span) =>
                      span.attributes?.['next.span_type'] ===
                        'LoadComponents.loadRouteModule' &&
                      span.traceId === rootSpan?.traceId
                  )

                  expect(rootSpan).toBeDefined()
                  expect(loadSpans).toEqual([
                    expect.objectContaining({
                      runtime: 'nodejs',
                      name: 'load route module',
                      traceId: rootSpan?.traceId,
                      attributes: {
                        'next.span_category': 'nextjs',
                        'next.span_name': 'load route module',
                        'next.span_type': 'LoadComponents.loadRouteModule',
                      },
                      status: { code: 0 },
                    }),
                  ])
                })
              }
            )

            it('should trace route module preparation', async () => {
              const pathname = '/api/app/param/data'
              await next.fetch(pathname)

              await retry(async () => {
                const spans = getCollector().getSpans()
                const rootSpan = spans.find(
                  (span) =>
                    span.attributes?.['next.span_type'] ===
                      'BaseServer.handleRequest' &&
                    span.attributes?.['http.target'] === pathname
                )
                const prepareSpans = spans.filter(
                  (span) =>
                    span.attributes?.['next.span_type'] ===
                      'RouteModule.prepare' &&
                    span.traceId === rootSpan?.traceId
                )

                expect(rootSpan).toBeDefined()
                expect(prepareSpans).toEqual([
                  expect.objectContaining({
                    runtime: 'nodejs',
                    name: 'prepare route module',
                    traceId: rootSpan?.traceId,
                    attributes: {
                      'next.span_category': 'nextjs',
                      'next.span_name': 'prepare route module',
                      'next.span_type': 'RouteModule.prepare',
                    },
                    status: { code: 0 },
                  }),
                ])
              })
            })
          }
          it('should handle route handlers in app router', async () => {
            await next.fetch('/api/app/param/data', env.fetchInit)

            await expectTrace(getCollector(), [
              {
                name: 'GET /api/app/[param]/data',
                attributes: {
                  'http.method': 'GET',
                  'http.route': '/api/app/[param]/data',
                  'http.status_code': 200,
                  'http.target': '/api/app/param/data',
                  'next.route': '/api/app/[param]/data',
                  'next.span_name': 'GET /api/app/[param]/data',
                  'next.span_type': 'BaseServer.handleRequest',
                },
                kind: 1,
                status: { code: 0 },
                traceId: env.span.traceId,
                parentId: env.span.rootParentId,
                spans: [
                  {
                    name: 'executing api route (app) /api/app/[param]/data',
                    attributes: {
                      'next.route': '/api/app/[param]/data',
                      'next.span_name':
                        'executing api route (app) /api/app/[param]/data',
                      'next.span_type': 'AppRouteRouteHandlers.runHandler',
                    },
                    kind: 0,
                    status: { code: 0 },
                  },
                  ...(useDirectEntrypointHandler
                    ? []
                    : [
                        {
                          name: 'resolve page components',
                          attributes: {
                            'next.route': '/api/app/[param]/data',
                            'next.span_name': 'resolve page components',
                            'next.span_type':
                              'NextNodeServer.findPageComponents',
                          },
                          kind: 0,
                          status: { code: 0 },
                        },
                      ]),
                  {
                    name: 'start response',
                    attributes: {
                      'next.span_name': 'start response',
                      'next.span_type': 'NextNodeServer.startResponse',
                    },
                    kind: 0,
                    status: { code: 0 },
                  },
                ],
              },
            ])
          })

          it('should preserve the committed status when a route response stream errors', async () => {
            const response = await next.fetch(
              '/api/app/param/stream-error',
              env.fetchInit
            )

            expect(response.status).toBe(200)
            await expect(response.text()).rejects.toThrow()

            await retry(() => {
              expect(next.cliOutput).toContain(
                '[instrumentation] observed app route stream error'
              )
            })

            await expectTrace(getCollector(), [
              {
                name: 'GET /api/app/[param]/stream-error',
                attributes: {
                  'http.method': 'GET',
                  'http.route': '/api/app/[param]/stream-error',
                  'http.status_code': 200,
                  'http.target': '/api/app/param/stream-error',
                  'next.route': '/api/app/[param]/stream-error',
                  'next.span_name': 'GET /api/app/[param]/stream-error',
                  'next.span_type': 'BaseServer.handleRequest',
                  'error.type': 'Error',
                },
                kind: 1,
                status: { code: 2, message: 'failed to pipe response' },
                traceId: env.span.traceId,
                parentId: env.span.rootParentId,
                spans: [
                  {
                    name: 'executing api route (app) /api/app/[param]/stream-error',
                    attributes: {
                      'next.route': '/api/app/[param]/stream-error',
                      'next.span_name':
                        'executing api route (app) /api/app/[param]/stream-error',
                      'next.span_type': 'AppRouteRouteHandlers.runHandler',
                    },
                    kind: 0,
                    status: { code: 0 },
                  },
                  ...(useDirectEntrypointHandler
                    ? []
                    : [
                        {
                          name: 'resolve page components',
                          attributes: {
                            'next.route': '/api/app/[param]/stream-error',
                            'next.span_name': 'resolve page components',
                            'next.span_type':
                              'NextNodeServer.findPageComponents',
                          },
                          kind: 0,
                          status: { code: 0 },
                        },
                      ]),
                  {
                    name: 'start response',
                    attributes: {
                      'next.span_name': 'start response',
                      'next.span_type': 'NextNodeServer.startResponse',
                    },
                    kind: 0,
                    status: { code: 0 },
                  },
                ],
              },
            ])
          })

          if (useDirectEntrypointHandler && env.name === 'root context') {
            it('should end a committed response when pending revalidation fails', async () => {
              const response = await next.fetch(
                '/api/app/param/revalidation-error'
              )

              expect(response.status).toBe(200)

              const rejectResponse = await next.fetch(
                '/api/app/param/revalidation-error/reject'
              )
              expect(rejectResponse.status).toBe(204)
              await expect(response.text()).resolves.toBe('committed')
            })
          }

          it('should record accurate status code for non-200 route handler responses', async () => {
            await next.fetch('/api/app/param/status', env.fetchInit)

            await expectTrace(getCollector(), [
              {
                name: 'GET /api/app/[param]/status',
                attributes: {
                  'http.method': 'GET',
                  'http.route': '/api/app/[param]/status',
                  'http.status_code': 418,
                  'http.target': '/api/app/param/status',
                  'next.route': '/api/app/[param]/status',
                  'next.span_name': 'GET /api/app/[param]/status',
                  'next.span_type': 'BaseServer.handleRequest',
                },
                kind: 1,
                status: { code: 0 },
                traceId: env.span.traceId,
                parentId: env.span.rootParentId,
                spans: [
                  {
                    name: 'executing api route (app) /api/app/[param]/status',
                    attributes: {
                      'next.route': '/api/app/[param]/status',
                      'next.span_name':
                        'executing api route (app) /api/app/[param]/status',
                      'next.span_type': 'AppRouteRouteHandlers.runHandler',
                    },
                    kind: 0,
                    status: { code: 0 },
                  },
                  ...(useDirectEntrypointHandler
                    ? []
                    : [
                        {
                          name: 'resolve page components',
                          attributes: {
                            'next.route': '/api/app/[param]/status',
                            'next.span_name': 'resolve page components',
                            'next.span_type':
                              'NextNodeServer.findPageComponents',
                          },
                          kind: 0,
                          status: { code: 0 },
                        },
                      ]),
                  {
                    name: 'start response',
                    attributes: {
                      'next.span_name': 'start response',
                      'next.span_type': 'NextNodeServer.startResponse',
                    },
                    kind: 0,
                    status: { code: 0 },
                  },
                ],
              },
            ])
          })

          it('should record status code for failing handler', async () => {
            await next.fetch('/api/app/param/error', env.fetchInit)

            await expectTrace(getCollector(), [
              {
                name: 'GET /api/app/[param]/error',
                attributes: {
                  'http.method': 'GET',
                  'http.route': '/api/app/[param]/error',
                  'http.status_code': 500,
                  'http.target': '/api/app/param/error',
                  'next.route': '/api/app/[param]/error',
                  'next.span_name': 'GET /api/app/[param]/error',
                  'next.span_type': 'BaseServer.handleRequest',
                },
                kind: 1,
                status: { code: 2 },
                traceId: env.span.traceId,
                parentId: env.span.rootParentId,
                spans: [
                  {
                    name: 'executing api route (app) /api/app/[param]/error',
                    attributes: {
                      'next.route': '/api/app/[param]/error',
                      'next.span_name':
                        'executing api route (app) /api/app/[param]/error',
                      'next.span_type': 'AppRouteRouteHandlers.runHandler',
                    },
                    kind: 0,
                    status: { code: 2, message: 'foobar' },
                  },
                  ...(useDirectEntrypointHandler
                    ? []
                    : [
                        {
                          name: 'resolve page components',
                          attributes: {
                            'next.route': '/api/app/[param]/error',
                            'next.span_name': 'resolve page components',
                            'next.span_type':
                              'NextNodeServer.findPageComponents',
                          },
                          kind: 0,
                          status: { code: 0 },
                        },
                      ]),
                ],
              },
            ])
          })

          itEdge(
            'should handle route handlers in app router on edge',
            async () => {
              await next.fetch('/api/app/param/data/edge', env.fetchInit)

              await expectTrace(
                getCollector(),
                [
                  {
                    runtime: 'edge',
                    traceId: env.span.traceId,
                    parentId: env.span.rootParentId,
                    name: 'executing api route (app) /api/app/[param]/data/edge',
                    attributes: {
                      'next.route': '/api/app/[param]/data/edge',
                      'next.span_name':
                        'executing api route (app) /api/app/[param]/data/edge',
                      'next.span_type': 'AppRouteRouteHandlers.runHandler',
                    },
                    kind: 0,
                    status: { code: 0 },
                  },
                ],
                true
              )
            }
          )

          itEdge('should handle failing handler on edge', async () => {
            await next.fetch('/api/app/param/error/edge', env.fetchInit)

            await expectTrace(
              getCollector(),
              [
                {
                  runtime: 'edge',
                  traceId: env.span.traceId,
                  parentId: env.span.rootParentId,
                  name: 'executing api route (app) /api/app/[param]/error/edge',
                  attributes: {
                    'next.route': '/api/app/[param]/error/edge',
                    'next.span_name':
                      'executing api route (app) /api/app/[param]/error/edge',
                    'next.span_type': 'AppRouteRouteHandlers.runHandler',
                  },
                  kind: 0,
                  status: { code: 2 },
                },
              ],
              true
            )
          })

          it('should handle error in RSC', async () => {
            await next.fetch(
              '/app/param/rsc-fetch/error?status=error',
              env.fetchInit
            )

            await expectTrace(getCollector(), [
              {
                name: 'GET /app/[param]/rsc-fetch/error',
                attributes: {
                  'http.method': 'GET',
                  'http.route': '/app/[param]/rsc-fetch/error',
                  'http.status_code': 500,
                  'http.target': '/app/param/rsc-fetch/error?status=error',
                  'next.route': '/app/[param]/rsc-fetch/error',
                  'next.rsc': false,
                  'next.span_name': 'GET /app/[param]/rsc-fetch/error',
                  'next.span_type': 'BaseServer.handleRequest',
                  'error.type': '500',
                },
                kind: 1,
                status: { code: 2 },
                traceId: env.span.traceId,
                parentId: env.span.rootParentId,
                spans: [
                  {
                    attributes: {
                      'next.clientComponentLoadCount': isNextDev ? 12 : 10,
                      'next.span_type': 'NextNodeServer.clientComponentLoading',
                    },
                    kind: 0,
                    name: 'NextNodeServer.clientComponentLoading',
                    status: { code: 0 },
                  },
                  {
                    name: 'render route (app) /app/[param]/rsc-fetch/error',
                    attributes: {
                      'next.route': '/app/[param]/rsc-fetch/error',
                      'next.span_name':
                        'render route (app) /app/[param]/rsc-fetch/error',
                      'next.span_type': 'AppRender.getBodyResult',
                    },
                    kind: 0,
                    status: { code: 2 },
                    spans: [
                      {
                        name: 'build component tree',
                        attributes: {
                          'next.span_name': 'build component tree',
                          'next.span_type':
                            'NextNodeServer.createComponentTree',
                        },
                        kind: 0,
                        status: { code: 0 },
                        spans: [
                          {
                            name: 'resolve segment modules',
                            attributes: {
                              'next.segment': '__PAGE__',
                              'next.span_name': 'resolve segment modules',
                              'next.span_type':
                                'NextNodeServer.getLayoutOrPageModule',
                            },
                            kind: 0,
                            status: { code: 0 },
                          },
                          {
                            name: 'resolve segment modules',
                            attributes: {
                              'next.segment': '[param]',
                              'next.span_name': 'resolve segment modules',
                              'next.span_type':
                                'NextNodeServer.getLayoutOrPageModule',
                            },
                            kind: 0,
                            status: { code: 0 },
                          },
                        ],
                      },
                      {
                        name: 'generateMetadata /app/[param]/layout',
                        attributes: {
                          'next.page': '/app/[param]/layout',
                          'next.span_name':
                            'generateMetadata /app/[param]/layout',
                          'next.span_type': 'ResolveMetadata.generateMetadata',
                        },
                        kind: 0,
                        status: { code: 0 },
                      },
                      {
                        name: 'generateMetadata /app/[param]/layout',
                        attributes: {
                          'next.page': '/app/[param]/layout',
                          'next.span_name':
                            'generateMetadata /app/[param]/layout',
                          'next.span_type': 'ResolveMetadata.generateMetadata',
                        },
                        kind: 0,
                        status: { code: 0 },
                      },
                      {
                        name: 'start response',
                        attributes: {
                          'next.span_name': 'start response',
                          'next.span_type': 'NextNodeServer.startResponse',
                        },
                        kind: 0,
                        status: { code: 0 },
                      },
                    ],
                  },
                  ...(useDirectEntrypointHandler
                    ? []
                    : [
                        {
                          name: 'resolve page components',
                          attributes: {
                            'next.route': '/app/[param]/rsc-fetch/error',
                            'next.span_name': 'resolve page components',
                            'next.span_type':
                              'NextNodeServer.findPageComponents',
                          },
                          kind: 0,
                          status: { code: 0 },
                        },
                      ]),
                ],
              },
            ])
          })

          it('should handle error inside Suspense boundary', async () => {
            await next.fetch('/app/param/loading/error', env.fetchInit)

            await expectTrace(getCollector(), [
              {
                name: 'GET /app/[param]/loading/error',
                attributes: {
                  'http.method': 'GET',
                  'http.route': '/app/[param]/loading/error',
                  // The response starts streaming before the error,
                  // so HTTP status is 200 (unlike synchronous errors which get 500)
                  'http.status_code': 200,
                  'http.target': '/app/param/loading/error',
                  'next.route': '/app/[param]/loading/error',
                  'next.rsc': false,
                  'next.span_name': 'GET /app/[param]/loading/error',
                  'next.span_type': 'BaseServer.handleRequest',
                },
                kind: 1,
                status: { code: 0 },
                traceId: env.span.traceId,
                parentId: env.span.rootParentId,
                spans: [
                  {
                    attributes: {
                      'next.clientComponentLoadCount': isNextDev ? 9 : 8,
                      'next.span_type': 'NextNodeServer.clientComponentLoading',
                    },
                    kind: 0,
                    name: 'NextNodeServer.clientComponentLoading',
                    status: { code: 0 },
                  },
                  {
                    name: 'render route (app) /app/[param]/loading/error',
                    attributes: {
                      'next.route': '/app/[param]/loading/error',
                      'next.span_name':
                        'render route (app) /app/[param]/loading/error',
                      'next.span_type': 'AppRender.getBodyResult',
                      'error.type': 'Error',
                    },
                    kind: 0,
                    // The render span should have error status because an error
                    // was thrown inside a Suspense boundary during streaming
                    status: {
                      code: 2,
                      message: 'Error inside Suspense boundary',
                    },
                    spans: [
                      {
                        name: 'build component tree',
                        attributes: {
                          'next.span_name': 'build component tree',
                          'next.span_type':
                            'NextNodeServer.createComponentTree',
                        },
                        kind: 0,
                        status: { code: 0 },
                        spans: [
                          {
                            name: 'resolve segment modules',
                            attributes: {
                              'next.segment': '__PAGE__',
                              'next.span_name': 'resolve segment modules',
                              'next.span_type':
                                'NextNodeServer.getLayoutOrPageModule',
                            },
                            kind: 0,
                            status: { code: 0 },
                          },
                          {
                            name: 'resolve segment modules',
                            attributes: {
                              'next.segment': '[param]',
                              'next.span_name': 'resolve segment modules',
                              'next.span_type':
                                'NextNodeServer.getLayoutOrPageModule',
                            },
                            kind: 0,
                            status: { code: 0 },
                          },
                        ],
                      },
                      {
                        name: 'generateMetadata /app/[param]/layout',
                        attributes: {
                          'next.page': '/app/[param]/layout',
                          'next.span_name':
                            'generateMetadata /app/[param]/layout',
                          'next.span_type': 'ResolveMetadata.generateMetadata',
                        },
                        kind: 0,
                        status: { code: 0 },
                      },
                      {
                        name: 'start response',
                        attributes: {
                          'next.span_name': 'start response',
                          'next.span_type': 'NextNodeServer.startResponse',
                        },
                        kind: 0,
                        status: { code: 0 },
                      },
                    ],
                  },
                  ...(useDirectEntrypointHandler
                    ? []
                    : [
                        {
                          name: 'resolve page components',
                          attributes: {
                            'next.route': '/app/[param]/loading/error',
                            'next.span_name': 'resolve page components',
                            'next.span_type':
                              'NextNodeServer.findPageComponents',
                          },
                          kind: 0,
                          status: { code: 0 },
                        },
                      ]),
                ],
              },
            ])
          })
        })

        describe('pages', () => {
          it('should handle getServerSideProps', async () => {
            await next.fetch('/pages/param/getServerSideProps', env.fetchInit)

            await expectTrace(getCollector(), [
              {
                name: 'GET /pages/[param]/getServerSideProps',
                attributes: {
                  'http.method': 'GET',
                  'http.route': '/pages/[param]/getServerSideProps',
                  'http.status_code': 200,
                  'http.target': '/pages/param/getServerSideProps',
                  'next.route': '/pages/[param]/getServerSideProps',
                  'next.span_name': 'GET /pages/[param]/getServerSideProps',
                  'next.span_type': 'BaseServer.handleRequest',
                },
                kind: 1,
                status: { code: 0 },
                traceId: env.span.traceId,
                parentId: env.span.rootParentId,
                spans: [
                  {
                    name: 'getServerSideProps /pages/[param]/getServerSideProps',
                    attributes: {
                      'next.route': '/pages/[param]/getServerSideProps',
                      'next.span_name':
                        'getServerSideProps /pages/[param]/getServerSideProps',
                      'next.span_type': 'Render.getServerSideProps',
                    },
                    kind: 0,
                    status: { code: 0 },
                  },
                  {
                    name: 'render route (pages) /pages/[param]/getServerSideProps',
                    attributes: {
                      'next.route': '/pages/[param]/getServerSideProps',
                      'next.span_name':
                        'render route (pages) /pages/[param]/getServerSideProps',
                      'next.span_type': 'Render.renderDocument',
                    },
                    kind: 0,
                    status: { code: 0 },
                  },
                  ...(useDirectEntrypointHandler
                    ? []
                    : [
                        {
                          name: 'resolve page components',
                          attributes: {
                            'next.route': '/pages/[param]/getServerSideProps',
                            'next.span_name': 'resolve page components',
                            'next.span_type':
                              'NextNodeServer.findPageComponents',
                          },
                          kind: 0,
                          status: { code: 0 },
                        },
                      ]),
                ],
              },
            ])
          })

          it("should handle getStaticProps when fallback: 'blocking'", async () => {
            const v = env.span.rootParentId ? '2' : ''
            await next.fetch(`/pages/param/getStaticProps${v}`, env.fetchInit)

            await expectTrace(getCollector(), [
              {
                name: `GET /pages/[param]/getStaticProps${v}`,
                attributes: {
                  'http.method': 'GET',
                  'http.route': `/pages/[param]/getStaticProps${v}`,
                  'http.status_code': 200,
                  'http.target': `/pages/param/getStaticProps${v}`,
                  'next.route': `/pages/[param]/getStaticProps${v}`,
                  'next.span_name': `GET /pages/[param]/getStaticProps${v}`,
                  'next.span_type': 'BaseServer.handleRequest',
                },
                kind: 1,
                status: { code: 0 },
                traceId: env.span.traceId,
                parentId: env.span.rootParentId,
                spans: [
                  {
                    name: `getStaticProps /pages/[param]/getStaticProps${v}`,
                    attributes: {
                      'next.route': `/pages/[param]/getStaticProps${v}`,
                      'next.span_name': `getStaticProps /pages/[param]/getStaticProps${v}`,
                      'next.span_type': 'Render.getStaticProps',
                    },
                    kind: 0,
                    status: { code: 0 },
                  },
                  {
                    name: `render route (pages) /pages/[param]/getStaticProps${v}`,
                    attributes: {
                      'next.route': `/pages/[param]/getStaticProps${v}`,
                      'next.span_name': `render route (pages) /pages/[param]/getStaticProps${v}`,
                      'next.span_type': 'Render.renderDocument',
                    },
                    kind: 0,
                    status: { code: 0 },
                  },
                  ...(useDirectEntrypointHandler
                    ? []
                    : [
                        {
                          name: 'resolve page components',
                          attributes: {
                            'next.route': `/pages/[param]/getStaticProps${v}`,
                            'next.span_name': 'resolve page components',
                            'next.span_type':
                              'NextNodeServer.findPageComponents',
                          },
                          kind: 0,
                          status: { code: 0 },
                        },
                      ]),
                ],
              },
            ])
          })

          itEdge('should handle getServerSideProps on edge', async () => {
            await next.fetch(
              '/pages/param/edge/getServerSideProps',
              env.fetchInit
            )

            await expectTrace(
              getCollector(),
              [
                {
                  runtime: 'edge',
                  traceId: env.span.traceId,
                  parentId: env.span.rootParentId,
                  name: 'GET /pages/[param]/edge/getServerSideProps',
                  kind: 1,
                  attributes: {
                    'next.span_name':
                      'GET /pages/[param]/edge/getServerSideProps',
                    'next.span_type': 'BaseServer.handleRequest',
                    'http.method': 'GET',
                    'http.target':
                      '/pages/param/edge/getServerSideProps?param=param',
                    'http.status_code': 200,
                    'next.route': '/pages/[param]/edge/getServerSideProps',
                    'http.route': '/pages/[param]/edge/getServerSideProps',
                  },
                  status: { code: 0 },
                  spans: [
                    {
                      name: 'getServerSideProps /pages/[param]/edge/getServerSideProps',
                      kind: 0,
                      attributes: {
                        'next.span_name':
                          'getServerSideProps /pages/[param]/edge/getServerSideProps',
                        'next.span_type': 'Render.getServerSideProps',
                        'next.route': '/pages/[param]/edge/getServerSideProps',
                      },
                      status: { code: 0 },
                    },
                    {
                      name: 'render route (pages) /pages/[param]/edge/getServerSideProps',
                      kind: 0,
                      attributes: {
                        'next.span_name':
                          'render route (pages) /pages/[param]/edge/getServerSideProps',
                        'next.span_type': 'Render.renderDocument',
                        'next.route': '/pages/[param]/edge/getServerSideProps',
                      },
                      status: { code: 0 },
                    },
                  ],
                },
              ],
              true
            )
          })

          it('should handle getServerSideProps exceptions', async () => {
            await next.fetch(
              '/pages/param/getServerSidePropsError',
              env.fetchInit
            )

            await expectTrace(getCollector(), [
              {
                name: 'GET /pages/[param]/getServerSidePropsError',
                attributes: {
                  'http.method': 'GET',
                  'http.route': '/pages/[param]/getServerSidePropsError',
                  'http.target': '/pages/param/getServerSidePropsError',
                  'next.route': '/pages/[param]/getServerSidePropsError',
                  'next.span_name':
                    'GET /pages/[param]/getServerSidePropsError',
                  'next.span_type': 'BaseServer.handleRequest',
                  ...(useDirectEntrypointHandler
                    ? {
                        // With direct entrypoints, this 500 error has to be handled by whatever is
                        // invoking the handler. And that same invoker is then also responsible for
                        // setting OTEL correctly.
                        'error.type': 'Error',
                        'http.status_code': 200,
                      }
                    : {
                        'error.type': '500',
                        'http.status_code': 500,
                      }),
                },
                kind: 1,
                status: { code: 2 },
                traceId: env.span.traceId,
                parentId: env.span.rootParentId,
                spans: [
                  {
                    name: 'getServerSideProps /pages/[param]/getServerSidePropsError',
                    attributes: {
                      'next.route': '/pages/[param]/getServerSidePropsError',
                      'next.span_name':
                        'getServerSideProps /pages/[param]/getServerSidePropsError',
                      'next.span_type': 'Render.getServerSideProps',
                      'error.type': 'Error',
                    },
                    kind: 0,
                    status: {
                      code: 2,
                      message: 'ServerSideProps error',
                    },
                    events: [
                      {
                        name: 'exception',
                        attributes: {
                          'exception.type': 'Error',
                          'exception.message': 'ServerSideProps error',
                        },
                      },
                    ],
                  },
                  ...(useDirectEntrypointHandler
                    ? []
                    : [
                        {
                          name: 'render route (pages) /_error',
                          attributes: {
                            'next.route': '/_error',
                            'next.span_name': 'render route (pages) /_error',
                            'next.span_type': 'Render.renderDocument',
                          },
                          kind: 0,
                          status: { code: 0 },
                        },

                        {
                          name: 'resolve page components',
                          attributes: {
                            'next.route': '/_error',
                            'next.span_name': 'resolve page components',
                            'next.span_type':
                              'NextNodeServer.findPageComponents',
                          },
                          kind: 0,
                          status: { code: 0 },
                        },
                      ]),
                  ...(isNextDev || useDirectEntrypointHandler
                    ? []
                    : [
                        {
                          name: 'resolve page components',
                          attributes: {
                            'next.route': '/500',
                            'next.span_name': 'resolve page components',
                            'next.span_type':
                              'NextNodeServer.findPageComponents',
                          },
                          kind: 0,
                          status: { code: 0 },
                        },
                        {
                          name: 'resolve page components',
                          attributes: {
                            'next.route': '/500',
                            'next.span_name': 'resolve page components',
                            'next.span_type':
                              'NextNodeServer.findPageComponents',
                          },
                          kind: 0,
                          status: { code: 0 },
                        },
                      ]),
                  ...(useDirectEntrypointHandler
                    ? []
                    : [
                        {
                          name: 'resolve page components',
                          attributes: {
                            'next.route':
                              '/pages/[param]/getServerSidePropsError',
                            'next.span_name': 'resolve page components',
                            'next.span_type':
                              'NextNodeServer.findPageComponents',
                          },
                          kind: 0,
                          status: { code: 0 },
                        },
                      ]),
                ],
              },
            ])
          })

          it('should handle getServerSideProps returning notFound', async () => {
            await next.fetch(
              '/pages/param/getServerSidePropsNotFound',
              env.fetchInit
            )

            await expectTrace(getCollector(), [
              {
                name: 'GET /pages/[param]/getServerSidePropsNotFound',
                attributes: {
                  'http.method': 'GET',
                  'http.route': '/pages/[param]/getServerSidePropsNotFound',
                  'http.status_code': 404,
                  'http.target': '/pages/param/getServerSidePropsNotFound',
                  'next.route': '/pages/[param]/getServerSidePropsNotFound',
                  'next.span_name':
                    'GET /pages/[param]/getServerSidePropsNotFound',
                  'next.span_type': 'BaseServer.handleRequest',
                },
                kind: 1,
                status: { code: 0 },
                traceId: env.span.traceId,
                parentId: env.span.rootParentId,
                spans: [
                  {
                    name: 'getServerSideProps /pages/[param]/getServerSidePropsNotFound',
                    attributes: {
                      'next.route': '/pages/[param]/getServerSidePropsNotFound',
                      'next.span_name':
                        'getServerSideProps /pages/[param]/getServerSidePropsNotFound',
                      'next.span_type': 'Render.getServerSideProps',
                    },
                    kind: 0,
                    status: {
                      code: 0,
                    },
                  },
                  ...(isNextDev
                    ? [
                        {
                          name: 'NextNodeServer.clientComponentLoading',
                          attributes: {
                            'next.clientComponentLoadCount': expect.any(Number),
                            'next.span_type':
                              'NextNodeServer.clientComponentLoading',
                          },
                          kind: 0,
                          status: { code: 0 },
                        },
                        {
                          name: 'render route (app) /_not-found',
                          attributes: {
                            'next.route': '/_not-found',
                            'next.span_name': 'render route (app) /_not-found',
                            'next.span_type': 'AppRender.getBodyResult',
                          },
                          kind: 0,
                          status: { code: 0 },
                        },
                      ]
                    : []),
                  ...(useDirectEntrypointHandler
                    ? []
                    : [
                        {
                          name: 'resolve page components',
                          attributes: {
                            'next.route': '/_not-found',
                            'next.span_name': 'resolve page components',
                            'next.span_type':
                              'NextNodeServer.findPageComponents',
                          },
                          kind: 0,
                          status: { code: 0 },
                        },
                        {
                          name: 'resolve page components',
                          attributes: {
                            'next.route':
                              '/pages/[param]/getServerSidePropsNotFound',
                            'next.span_name': 'resolve page components',
                            'next.span_type':
                              'NextNodeServer.findPageComponents',
                          },
                          kind: 0,
                          status: { code: 0 },
                        },
                      ]),
                ],
              },
            ])
          })

          it('should handle api routes in pages', async () => {
            await next.fetch('/api/pages/param/basic', env.fetchInit)

            await expectTrace(getCollector(), [
              {
                name: 'GET /api/pages/[param]/basic',
                attributes: {
                  'http.method': 'GET',
                  'http.route': '/api/pages/[param]/basic',
                  'http.status_code': 200,
                  'http.target': '/api/pages/param/basic',
                  'next.route': '/api/pages/[param]/basic',
                  'next.span_name': 'GET /api/pages/[param]/basic',
                  'next.span_type': 'BaseServer.handleRequest',
                },
                kind: 1,
                status: { code: 0 },
                traceId: env.span.traceId,
                parentId: env.span.rootParentId,
                spans: [
                  {
                    name: 'executing api route (pages) /api/pages/[param]/basic',
                    attributes: {
                      'next.span_name':
                        'executing api route (pages) /api/pages/[param]/basic',
                      'next.span_type': 'Node.runHandler',
                    },
                    kind: 0,
                    status: { code: 0 },
                  },
                ],
              },
            ])
          })

          itEdge('should handle api routes in pages on edge', async () => {
            await next.fetch('/api/pages/param/edge', env.fetchInit)

            await expectTrace(
              getCollector(),
              [
                {
                  runtime: 'edge',
                  traceId: env.span.traceId,
                  parentId: env.span.rootParentId,
                  name: 'executing api route (pages) /api/pages/[param]/edge',
                  attributes: {
                    'next.span_name':
                      'executing api route (pages) /api/pages/[param]/edge',
                    'next.span_type': 'Node.runHandler',
                  },
                  kind: 0,
                  status: { code: 0 },
                },
              ],
              true
            )
          })

          it('should handle failing api routes in pages', async () => {
            await next.fetch('/api/pages/param/error', env.fetchInit)

            await expectTrace(getCollector(), [
              {
                name: 'GET /api/pages/[param]/error',
                attributes: {
                  'http.method': 'GET',
                  'http.route': '/api/pages/[param]/error',
                  'http.status_code': 500,
                  'http.target': '/api/pages/param/error',
                  'next.route': '/api/pages/[param]/error',
                  'next.span_name': 'GET /api/pages/[param]/error',
                  'next.span_type': 'BaseServer.handleRequest',
                },
                kind: 1,
                status: { code: 2 },
                traceId: env.span.traceId,
                parentId: env.span.rootParentId,
                spans: [
                  {
                    name: 'executing api route (pages) /api/pages/[param]/error',
                    attributes: {
                      'next.span_name':
                        'executing api route (pages) /api/pages/[param]/error',
                      'next.span_type': 'Node.runHandler',
                    },
                    kind: 0,
                    // TODO this difference is odd
                    status: { code: isNextDev ? 2 : 0 },
                  },
                  ...(isNextDev
                    ? [
                        {
                          name: 'render route (pages) /_error',
                          attributes: {
                            'next.route': '/_error',
                            'next.span_name': 'render route (pages) /_error',
                            'next.span_type': 'Render.renderDocument',
                          },
                          kind: 0,
                          status: { code: 0 },
                        },

                        {
                          name: 'resolve page components',
                          attributes: {
                            'next.route': '/_error',
                            'next.span_name': 'resolve page components',
                            'next.span_type':
                              'NextNodeServer.findPageComponents',
                          },
                          kind: 0,
                          status: { code: 0 },
                        },
                      ]
                    : []),
                ],
              },
            ])
          })

          itEdge(
            'should handle failing api routes in pages on edge',
            async () => {
              await next.fetch('/api/pages/param/error-edge', env.fetchInit)

              await expectTrace(
                getCollector(),
                [
                  {
                    runtime: 'edge',
                    traceId: env.span.traceId,
                    parentId: env.span.rootParentId,
                    name: 'executing api route (pages) /api/pages/[param]/error-edge',
                    attributes: {
                      'next.span_name':
                        'executing api route (pages) /api/pages/[param]/error-edge',
                      'next.span_type': 'Node.runHandler',
                    },
                    kind: 0,
                    status: { code: 2 },
                  },
                ],
                true
              )
            }
          )
        })
      }
    )
  }
})

if (isNextDev) {
  describe.each([
    { mode: 'default', verbose: '0', sample: 'true' },
    { mode: 'verbose', verbose: '1', sample: 'true' },
    { mode: 'not sampled', verbose: '0', sample: 'false' },
  ])('stream error request spans ($mode)', ({ verbose, sample }) => {
    const {
      next: { next },
      getCollector,
    } = setupOpenTelemetry({
      env: { NEXT_OTEL_VERBOSE: verbose, TEST_OTEL_SAMPLE: sample },
    })
    const target = '/api/app/param/stream-error'
    const spanType = 'BaseServer.handleRequest'
    const message = 'failed to pipe response'

    it('keeps the committed 200 and records the exception once on the request span', async () => {
      const response = await next.fetch(target)
      expect(response.status).toBe(200)
      await expect(response.text()).rejects.toThrow()

      await retry(async () => {
        const snapshotResponse = await next.fetch(
          '/_next/development/request-insights'
        )
        expect(snapshotResponse.status).toBe(200)
        const { requests }: RequestInsightsSnapshot =
          await snapshotResponse.json()
        const request = requests.find((insight) => insight.url === target)
        expect(request).toMatchObject({ status: 'error' })
        const roots = request!.spans.filter(
          (span) => span.attributes?.['next.span_type'] === spanType
        )
        expect(roots).toHaveLength(1)
        const [root] = roots
        expect(root).toMatchObject({
          status: 'error',
          attributes: { 'http.status_code': 200 },
          error: { type: 'Error', message },
        })
        expect(
          root.events?.filter((event) => event.name === 'exception')
        ).toHaveLength(1)
        expect(
          request!.spans.filter((span) =>
            span.events?.some((event) => event.name === 'exception')
          )
        ).toEqual([root])

        const spans = getCollector().getSpans()
        const exported = spans.filter(
          (span) =>
            span.attributes?.['next.span_type'] === spanType &&
            span.attributes?.['http.target'] === target
        )
        if (sample === 'false') {
          expect(exported).toEqual([])
        } else {
          expect(exported).toHaveLength(1)
          const [requestSpan] = exported
          expect(requestSpan).toMatchObject({
            id: root.spanId,
            status: { code: 2, message },
            attributes: { 'http.status_code': 200, 'error.type': 'Error' },
          })
          expect(
            requestSpan.events?.filter((event) => event.name === 'exception')
          ).toHaveLength(1)
          expect(
            spans.filter(
              (span) =>
                span.traceId === requestSpan.traceId &&
                span.events?.some((event) => event.name === 'exception')
            )
          ).toEqual([requestSpan])
        }
      })
    })
  })
}
