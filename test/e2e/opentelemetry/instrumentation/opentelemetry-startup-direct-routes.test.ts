import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'
import {
  EXTERNAL,
  expectTrace,
  setupCollector,
} from '../instrumentation-test-utils'

// The custom entrypoint server runs with built route modules.
// @force-gate start
describe('opentelemetry with direct entrypoint handler', () => {
  const { next, skipped } = nextTestSetup({
    files: __dirname,
    skipStart: true,
    dependencies: require('./package.json').dependencies,
    startCommand: 'pnpm start-entrypoint',
    packageJson: {
      scripts: {
        'start-entrypoint': 'pnpm tsx custom-entrypoint-server.ts',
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

  const getCollector = setupCollector(next)

  const directEntrypointCases = [
    { pathname: '/app/param/rsc-fetch', route: '/app/[param]/rsc-fetch' },
    { pathname: '/api/app/param/data', route: '/api/app/[param]/data' },
    {
      pathname: '/pages/param/getServerSideProps',
      route: '/pages/[param]/getServerSideProps',
    },
    {
      pathname: '/api/pages/param/basic',
      route: '/api/pages/[param]/basic',
    },
  ] as const

  describe.each(directEntrypointCases)(
    'direct entrypoint $pathname',
    ({ pathname, route }) => {
      it(`should add route names to handleRequest and parent spans for direct entrypoint ${pathname}`, async () => {
        const response = await next.fetch(pathname)
        expect(response.status).toBe(200)

        await retry(
          async () => {
            const spans = getCollector().getSpans()
            const handleRequestSpan = spans.find((span) => {
              if (
                span.attributes?.['next.span_type'] !==
                'BaseServer.handleRequest'
              ) {
                return false
              }
              const target = span.attributes?.['http.target'] as
                | string
                | undefined
              return Boolean(target && target.includes(pathname))
            })

            expect(handleRequestSpan).toBeDefined()
            expect(handleRequestSpan!.name).toBe(`GET ${route}`)
            expect(handleRequestSpan!.attributes?.['http.target']).toContain(
              pathname
            )
            expect(handleRequestSpan!.attributes?.['next.route']).toBe(route)
            expect(handleRequestSpan!.attributes?.['http.route']).toBe(route)
            expect(handleRequestSpan!.attributes?.['next.span_name']).toBe(
              `GET ${route}`
            )

            const parentSpan = spans.find(
              (span) =>
                span.traceId === handleRequestSpan!.traceId &&
                !span.parentId &&
                !span.attributes?.['next.span_type'] &&
                span.name === handleRequestSpan!.name
            )
            expect(parentSpan).toBeDefined()
            expect(parentSpan!.name).toBe(`GET ${route}`)
          },
          30_000,
          1_000,
          `direct entrypoint span route naming ${pathname}`
        )
      })

      it(`should propagate incoming context without next-server wrapper for direct entrypoint ${pathname}`, async () => {
        const response = await next.fetch(pathname, {
          headers: {
            traceparent: `00-${EXTERNAL.traceId}-${EXTERNAL.spanId}-01`,
          },
        })
        expect(response.status).toBe(200)

        await expectTrace(getCollector(), [
          {
            name: `GET ${route}`,
            traceId: EXTERNAL.traceId,
            parentId: EXTERNAL.spanId,
            attributes: {
              'http.target': pathname,
              'next.span_type': 'BaseServer.handleRequest',
              'http.route': route,
              'next.route': route,
            },
          },
        ])
      })
    }
  )
})
