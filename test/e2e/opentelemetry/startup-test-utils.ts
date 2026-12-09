import path from 'path'
import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'
import { type Collector, connectCollector } from './instrumentation/collector'

export function runInstrumentationStartupTest({
  useDirectEntrypointHandler = false,
} = {}) {
  let collector: Collector | undefined
  const { next, skipped } = nextTestSetup({
    files: path.join(__dirname, 'instrumentation'),
    skipDeployment: !useDirectEntrypointHandler,
    skipStart: true,
    dependencies: require('./instrumentation/package.json').dependencies,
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

  it('should trace instrumentation startup', async () => {
    collector = await connectCollector()
    next.env.TEST_OTEL_COLLECTOR_PORT = String(collector.port)
    await next.start()
    await next.fetch('/app/param/rsc-fetch')

    await retry(async () => {
      const spans = collector?.getSpans() ?? []
      const loadModuleSpan = spans.find(
        (span) =>
          span.attributes?.['next.span_type'] === 'Instrumentation.loadModule'
      )
      const registerSpan = spans.find(
        (span) =>
          span.attributes?.['next.span_type'] === 'Instrumentation.register'
      )

      expect(
        spans.filter((span) =>
          ['Instrumentation.loadModule', 'Instrumentation.register'].includes(
            span.attributes?.['next.span_type'] as string
          )
        )
      ).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            runtime: 'nodejs',
            name: 'load instrumentation module',
            attributes: {
              'next.span_category': 'nextjs',
              'next.span_name': 'load instrumentation module',
              'next.span_type': 'Instrumentation.loadModule',
            },
            status: { code: 0 },
          }),
          expect.objectContaining({
            runtime: 'nodejs',
            name: 'register instrumentation',
            attributes: {
              'next.span_category': 'nextjs',
              'next.span_name': 'register instrumentation',
              'next.span_type': 'Instrumentation.register',
            },
            status: { code: 0 },
          }),
        ])
      )
      expect(loadModuleSpan?.timestamp).toBeLessThanOrEqual(
        registerSpan!.timestamp!
      )
      if (useDirectEntrypointHandler) {
        // Direct entrypoints register instrumentation in the first request,
        // so the lifecycle spans are children of its request span.
        for (const span of [loadModuleSpan, registerSpan]) {
          const parent = spans.find(({ id }) => id === span?.parentId)
          expect(parent?.attributes?.['next.span_type']).toBe(
            'BaseServer.handleRequest'
          )
          expect(span?.traceId).toBe(parent!.traceId)
        }
      } else {
        // `next start` registers instrumentation at startup, outside of any
        // request, so the lifecycle spans are roots.
        expect(loadModuleSpan?.parentId).toBeUndefined()
        expect(registerSpan?.parentId).toBeUndefined()
      }
    })
  })
}
