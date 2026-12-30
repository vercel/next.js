import { isNextDev, nextTestSetup } from 'e2e-utils'
import { expectTrace, setupCollector } from '../instrumentation-test-utils'

// These tests start a custom Next.js server (custom-server.ts),
// which is not supported in deploy mode.
// @force-gate !deploy
describe('opentelemetry with custom server', () => {
  const { next, isTurbopack } = nextTestSetup({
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
                  'next.clientComponentLoadCount': isNextDev
                    ? isTurbopack
                      ? 7
                      : 8
                    : isTurbopack
                      ? 6
                      : 7,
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
                    name: `fetch GET http://localhost:${getCollector().port}/test-target`,
                    attributes: {
                      'http.method': 'GET',
                      'http.url': `http://localhost:${getCollector().port}/test-target`,
                      'net.peer.name': 'localhost',
                      'net.peer.port': String(getCollector().port),
                      'next.span_name': `fetch GET http://localhost:${getCollector().port}/test-target`,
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
