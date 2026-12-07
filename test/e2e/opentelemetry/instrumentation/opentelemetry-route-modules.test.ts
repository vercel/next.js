import { isNextStart, nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'
import { type Collector, connectCollector } from './collector'
import { EXTERNAL } from '../instrumentation-test-utils'

if (isNextStart) {
  describe.each([
    {
      name: 'without parent span',
      withParentSpan: false,
      coldTraceparent: false,
    },
    {
      name: 'without parent span, cold request with traceparent',
      withParentSpan: false,
      coldTraceparent: true,
    },
    { name: 'with parent span', withParentSpan: true, coldTraceparent: false },
  ])(
    'opentelemetry route module preparation with direct entrypoint handler $name',
    ({ withParentSpan, coldTraceparent }) => {
      let collector: Collector | undefined
      const { next, skipped } = nextTestSetup({
        files: __dirname,
        skipStart: true,
        dependencies: require('./package.json').dependencies,
        startCommand: 'pnpm start-entrypoint',
        packageJson: {
          scripts: {
            'start-entrypoint': withParentSpan
              ? 'pnpm tsx custom-entrypoint-server.ts'
              : 'pnpm tsx custom-entrypoint-server.ts --without-parent-span',
          },
        },
        serverReadyPattern: /- Local:/,
        env: {
          NEXT_TELEMETRY_DISABLED: '1',
          NODE_ENV: 'production',
        },
      })

      if (skipped) {
        return
      }

      afterAll(async () => {
        await collector?.shutdown()
      })

      const pathnames = [
        '/app/param/rsc-fetch',
        '/api/app/param/data',
        '/pages/param/getServerSideProps',
        '/api/pages/param/basic',
      ]

      it('should trace route module preparation inside the request span', async () => {
        const connectedCollector = await connectCollector()
        collector = connectedCollector
        next.env.TEST_OTEL_COLLECTOR_PORT = String(connectedCollector.port)
        await next.start()

        // The first request starts the process (cold: instrumentation is
        // registered and route modules are loaded), the later ones are warm.
        // The parent-span harness starts its own root span without extracting
        // incoming headers, so incoming propagation only applies without it.
        const requests: { id: string; cold: boolean; traceparent: boolean }[] =
          []
        for (const [index, pathname] of pathnames.entries()) {
          for (const variant of [
            { traceparent: index === 0 && coldTraceparent },
            { traceparent: false },
            ...(withParentSpan ? [] : [{ traceparent: true }]),
          ]) {
            const id = Math.random().toString(36).slice(2)
            const res = await next.fetch(`${pathname}?id=${id}`, {
              headers: variant.traceparent
                ? {
                    traceparent: `00-${EXTERNAL.traceId}-${EXTERNAL.spanId}-01`,
                  }
                : {},
            })
            expect(res.status).toBe(200)
            requests.push({
              id,
              cold: index === 0 && requests.length === 0,
              traceparent: variant.traceparent,
            })
          }
        }

        await retry(async () => {
          const spans = connectedCollector.getAllSpans()
          const byId = new Map(spans.map((span) => [span.id, span]))
          const prepareSpans = spans.filter(
            (span) =>
              span.attributes?.['next.span_type'] === 'RouteModule.prepare'
          )

          // Every route module preparation belongs to a request: none starts
          // a trace of its own.
          for (const span of prepareSpans) {
            expect(span).toEqual(
              expect.objectContaining({
                // The parent-span harness exports through its own provider,
                // which doesn't record the runtime.
                ...(withParentSpan ? {} : { runtime: 'nodejs' }),
                name: 'prepare route module',
                attributes: {
                  'next.span_category': 'nextjs',
                  'next.span_name': 'prepare route module',
                  'next.span_type': 'RouteModule.prepare',
                },
                status: { code: 0 },
              })
            )
            const parent = byId.get(span.parentId!)
            expect(parent?.attributes?.['next.span_type']).toBe(
              'BaseServer.handleRequest'
            )
            expect(span.traceId).toMatch(/^[0-9a-f]{32}$/)
            expect(span.traceId).toBe(parent!.traceId)
          }

          for (const { id, cold, traceparent } of requests) {
            const requestSpans = spans.filter(
              (span) =>
                span.attributes?.['next.span_type'] ===
                  'BaseServer.handleRequest' &&
                String(span.attributes?.['http.target'] ?? '').includes(
                  `id=${id}`
                )
            )
            expect({ id, cold, requestSpans: requestSpans.length }).toEqual({
              id,
              cold,
              requestSpans: 1,
            })
            const [requestSpan] = requestSpans
            expect(requestSpan.traceId).toMatch(/^[0-9a-f]{32}$/)

            // The request's route module preparation is nested in its span.
            const requestPrepareSpans = prepareSpans.filter(
              (span) => span.parentId === requestSpan.id
            )
            expect(requestPrepareSpans).toHaveLength(1)
            expect(requestPrepareSpans[0].traceId).toBe(requestSpan.traceId)

            // ...and the request span continues the request's context.
            if (withParentSpan) {
              const parent = byId.get(requestSpan.parentId!)
              expect(parent).toBeDefined()
              expect(parent!.attributes?.['next.span_type']).toBeUndefined()
              expect(parent!.traceId).toBe(requestSpan.traceId)
            } else if (traceparent) {
              expect(requestSpan.traceId).toBe(EXTERNAL.traceId)
              expect(requestSpan.parentId).toBe(EXTERNAL.spanId)
            } else {
              expect(requestSpan.parentId).toBeUndefined()
            }
          }

          // The cold request registered instrumentation, so the lifecycle
          // spans of `instrumentation.ts` are children of its request span
          // instead of separate traces.
          const coldRequest = requests.find((request) => request.cold)!
          const coldRequestSpan = spans.find(
            (span) =>
              span.attributes?.['next.span_type'] ===
                'BaseServer.handleRequest' &&
              String(span.attributes?.['http.target'] ?? '').includes(
                `id=${coldRequest.id}`
              )
          )!
          expect(coldRequest.traceparent).toBe(coldTraceparent)
          for (const [type, name] of [
            ['Instrumentation.loadModule', 'load instrumentation module'],
            ['Instrumentation.register', 'register instrumentation'],
          ]) {
            const lifecycleSpans = spans.filter(
              (span) => span.attributes?.['next.span_type'] === type
            )
            expect(lifecycleSpans).toEqual([
              expect.objectContaining({
                ...(withParentSpan ? {} : { runtime: 'nodejs' }),
                name,
                parentId: coldRequestSpan.id,
                traceId: coldRequestSpan.traceId,
                attributes: {
                  'next.span_category': 'nextjs',
                  'next.span_name': name,
                  'next.span_type': type,
                },
                status: { code: 0 },
              }),
            ])
            // The request span is backdated to cover registration.
            expect(coldRequestSpan.timestamp!).toBeLessThanOrEqual(
              lifecycleSpans[0].timestamp!
            )
          }
        })
      })
    }
  )
}

describe.each(
  [
    { name: 'default', useDirectEntrypointHandler: false },
    isNextStart && {
      name: 'direct entrypoints',
      useDirectEntrypointHandler: true,
    },
  ].filter(Boolean)
)(
  'opentelemetry App Route module loading - $name',
  ({ useDirectEntrypointHandler }) => {
    let collector: Collector | undefined
    const { next, skipped } = nextTestSetup({
      files: __dirname,
      skipDeployment: true,
      skipStart: true,
      dependencies: require('./package.json').dependencies,
      ...(!useDirectEntrypointHandler
        ? {
            env: {
              NEXT_TELEMETRY_DISABLED: '1',
            },
          }
        : {
            startCommand: 'pnpm start-entrypoint',
            packageJson: {
              scripts: {
                'start-entrypoint':
                  'pnpm tsx custom-entrypoint-server.ts --without-parent-span',
              },
            },
            serverReadyPattern: /- Local:/,
            env: {
              NEXT_TELEMETRY_DISABLED: '1',
              NODE_ENV: 'production',
            },
          }),
    })

    if (skipped) {
      return
    }

    afterAll(async () => {
      await collector?.shutdown()
    })

    it('should trace cold App Route module loading once', async () => {
      collector = await connectCollector()
      next.env.TEST_OTEL_COLLECTOR_PORT = String(collector.port)
      await next.start()

      const pathname = '/api/app/param/data'
      const route = '/api/app/[param]/data'
      expect((await next.fetch(pathname)).status).toBe(200)

      let coldSpanId: string | undefined
      await retry(async () => {
        const spans = collector?.getSpans() ?? []
        const rootSpan = spans.find(
          (span) =>
            span.attributes?.['next.span_type'] ===
              'BaseServer.handleRequest' &&
            span.attributes?.['http.target'] === pathname
        )
        const moduleLoadSpans = spans.filter(
          (span) =>
            span.attributes?.['next.span_type'] ===
              'AppRouteRouteModule.loadUserland' &&
            span.attributes?.['next.route'] === route
        )

        expect(rootSpan).toBeDefined()
        expect(moduleLoadSpans).toEqual([
          expect.objectContaining({
            runtime: 'nodejs',
            name: 'load app route module',
            traceId: rootSpan?.traceId,
            attributes: {
              'next.route': route,
              'next.span_category': 'nextjs',
              'next.span_name': 'load app route module',
              'next.span_type': 'AppRouteRouteModule.loadUserland',
            },
            status: { code: 0 },
          }),
        ])

        const moduleLoadSpan = moduleLoadSpans[0]
        const ancestorIds = new Set<string>()
        const parentBySpanId = new Map(
          spans.map((span) => [span.id, span.parentId])
        )
        let parentId = moduleLoadSpan.parentId
        while (parentId) {
          ancestorIds.add(parentId)
          parentId = parentBySpanId.get(parentId)
        }
        expect(ancestorIds).toContain(rootSpan?.id)
        coldSpanId = moduleLoadSpan.id
      })

      expect((await next.fetch(pathname)).status).toBe(200)
      await retry(async () => {
        const spans = collector?.getSpans() ?? []
        expect(
          spans.filter(
            (span) =>
              span.attributes?.['next.span_type'] ===
                'AppRouteRouteModule.loadUserland' &&
              span.attributes?.['next.route'] === route
          )
        ).toEqual([expect.objectContaining({ id: coldSpanId })])
        expect(
          spans.filter(
            (span) =>
              span.attributes?.['next.span_type'] ===
                'BaseServer.handleRequest' &&
              span.attributes?.['http.target'] === pathname
          )
        ).toHaveLength(2)
      })
    })
  }
)
