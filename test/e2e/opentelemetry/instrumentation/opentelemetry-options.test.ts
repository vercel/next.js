import { isNextDev, nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'
import type { SavedSpan } from './constants'
import {
  EXTERNAL,
  expectTrace,
  setupCollector,
} from '../instrumentation-test-utils'
;(process.env.__NEXT_CACHE_COMPONENTS ? describe.skip : describe)(
  'opentelemetry NEXT_OTEL_VERBOSE=1',
  () => {
    const { next, skipped } = nextTestSetup({
      files: __dirname,
      skipDeployment: true,
      skipStart: true,
      dependencies: require('./package.json').dependencies,
      env: {
        NEXT_TELEMETRY_DISABLED: '1',
        NEXT_OTEL_VERBOSE: '1',
      },
    })

    if (skipped) {
      return
    }

    const getCollector = setupCollector(next)

    // Regression for https://github.com/vercel/otel/issues/107.
    it('all spans (including verbose) inherit traceId from incoming traceparent header', async () => {
      const pathname = '/app/param/rsc-fetch'
      await next.fetch(pathname, {
        headers: {
          traceparent: `00-${EXTERNAL.traceId}-${EXTERNAL.spanId}-01`,
        },
      })

      let spans: SavedSpan[] = []
      await retry(async () => {
        const all = getCollector().getSpans()
        const root = all.find(
          (s) =>
            s.attributes?.['next.span_type'] === 'BaseServer.handleRequest' &&
            s.attributes?.['http.target'] === pathname
        )
        expect(root).toBeDefined()
        expect(root!.traceId).toBe(EXTERNAL.traceId)

        spans = all.filter((s) => s.traceId === root!.traceId)
        expect(spans.length).toBeGreaterThan(1)

        const verbose = spans.find(
          (s) =>
            s.attributes?.['next.span_type'] === 'NextServer.getRequestHandler'
        )
        expect(verbose).toBeDefined()
        expect(verbose!.traceId).toBe(EXTERNAL.traceId)
        const parentSpanId = verbose!.parentId
        expect(parentSpanId).toBe(EXTERNAL.spanId)
      })

      for (const span of spans) {
        expect(span.traceId).toBe(EXTERNAL.traceId)
      }
    })
  }
)

describe('opentelemetry with disabled fetch tracing', () => {
  const { next, skipped } = nextTestSetup({
    files: __dirname,
    skipDeployment: true,
    skipStart: true,
    dependencies: require('./package.json').dependencies,
    env: {
      NEXT_OTEL_FETCH_DISABLED: '1',
    },
  })

  if (skipped) {
    return
  }

  const getCollector = setupCollector(next)
  ;(process.env.__NEXT_CACHE_COMPONENTS ? describe.skip : describe)(
    'root context',
    () => {
      describe('app router with disabled fetch', () => {
        it('should handle RSC with disabled fetch', async () => {
          await next.fetch('/app/param/rsc-fetch')

          await expectTrace(getCollector(), [
            {
              name: 'GET /app/[param]/rsc-fetch',
              traceId: '[trace-id]',
              parentId: undefined,
              spans: [
                {
                  name: 'NextNodeServer.clientComponentLoading',
                },
                {
                  name: 'render route (app) /app/[param]/rsc-fetch',
                  spans: [
                    {
                      name: 'build component tree',
                      spans: [
                        {
                          name: 'resolve segment modules',
                        },
                        {
                          name: 'resolve segment modules',
                        },
                      ],
                    },
                    {
                      name: 'generateMetadata /app/[param]/layout',
                    },
                    {
                      name: 'generateMetadata /app/[param]/rsc-fetch/page',
                    },
                    {
                      name: 'start response',
                    },
                  ],
                },
                {
                  name: 'resolve page components',
                },
              ],
            },
          ])
        })
      })
    }
  )
})

// These tests start a custom Next.js server (custom-server.ts),
// which is not supported in deploy mode.
// @force-gate !deploy
describe('opentelemetry with custom server', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    skipStart: true,
    dependencies: require('./package.json').dependencies,
    startCommand: 'pnpm start',
    packageJson: {
      scripts: {
        start: 'pnpm tsx custom-server.ts',
      },
    },
    serverReadyPattern: /- Local:/,
    env: {
      NEXT_TELEMETRY_DISABLED: '1',
      NODE_ENV: isNextDev ? 'development' : 'production',
    },
  })

  const getCollector = setupCollector(next)

  it('should set attributes correctly on handleRequest span', async () => {
    await next.fetch('/app/param/rsc-fetch')

    await expectTrace(getCollector(), [
      {
        name: 'custom-server-request',
        traceId: '[trace-id]',
        parentId: undefined,
        spans: [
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
                  'next.span_name': 'render route (app) /app/[param]/rsc-fetch',
                  'next.span_type': 'AppRender.getBodyResult',
                },
                kind: 0,
                status: { code: 0 },
                spans: [
                  {
                    name: 'build component tree',
                    attributes: {
                      'next.span_name': 'build component tree',
                      'next.span_type': 'NextNodeServer.createComponentTree',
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
                      'next.span_name': 'fetch GET https://example.vercel.sh/',
                      'next.span_type': 'AppRender.fetch',
                    },
                    kind: 2,
                    status: { code: 0 },
                  },
                  {
                    name: 'generateMetadata /app/[param]/layout',
                    attributes: {
                      'next.page': '/app/[param]/layout',
                      'next.span_name': 'generateMetadata /app/[param]/layout',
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
              {
                name: 'resolve page components',
                attributes: {
                  'next.route': '/app/[param]/rsc-fetch',
                  'next.span_name': 'resolve page components',
                  'next.span_type': 'NextNodeServer.findPageComponents',
                },
                kind: 0,
                status: { code: 0 },
              },
            ],
          },
        ],
      },
    ])
  })
})
