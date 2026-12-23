import { FileRef, nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'
import { once } from 'node:events'
import type { AddressInfo, Server } from 'node:net'
import path from 'path'
import { type Collector, connectCollector } from './instrumentation/collector'
import type { SavedSpan } from './instrumentation/constants'

export const EXTERNAL = {
  traceId: 'ee75cd9e534ff5e9ed78b4a0c706f0f2',
  spanId: '0f6a325411bdc432',
} as const

type NextInstance = ReturnType<typeof nextTestSetup>['next']

export function setupCollector(next: NextInstance) {
  let collector: Collector | undefined

  // The app's span exporter remains active for the entire suite. Keep its
  // endpoint available for the same lifetime and only reset collected state.
  beforeAll(async () => {
    collector = await connectCollector()
    next.env.TEST_OTEL_COLLECTOR_PORT = String(collector.port)
    await next.start()
  })

  beforeEach(() => {
    collector?.reset()
  })

  afterAll(async () => {
    await collector?.shutdown()
  })

  return function getCollector(): Collector {
    if (!collector) {
      throw new Error('OpenTelemetry collector is not connected')
    }
    return collector
  }
}

export function setupOpenTelemetry({
  gateServer,
  useDirectEntrypointHandler,
  useNodeMiddleware,
  withParentSpan = false,
  env,
}: {
  gateServer?: Server
  useDirectEntrypointHandler?: boolean
  useNodeMiddleware?: boolean
  withParentSpan?: boolean
  env?: Record<string, string>
}) {
  const fixture = path.join(__dirname, 'instrumentation')
  const testSetup = nextTestSetup({
    files: fixture,
    skipDeployment: true,
    skipStart: true,
    dependencies: require('./instrumentation/package.json').dependencies,
    ...(!useDirectEntrypointHandler
      ? {
          env: {
            NEXT_OTEL_PERFORMANCE_PREFIX: 'client-component-loading-test',
            ...env,
            NEXT_TELEMETRY_DISABLED: '1',
          },
        }
      : {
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
        }),
    overrideFiles: useNodeMiddleware
      ? {
          'middleware.ts': new FileRef(
            path.join(fixture, 'middleware-node.ts')
          ),
        }
      : undefined,
  })
  if (!testSetup.skipped && gateServer) {
    // Bind before the collector and Next start so neither can take the gate's port.
    beforeAll(async () => {
      await once(gateServer.listen(0), 'listening')
      const { port } = gateServer.address() as AddressInfo
      testSetup.next.env.TEST_CLIENT_COMPONENT_GATE_PORT = String(port)
    })
    afterAll(async () => {
      if (!gateServer.listening) return
      // HTTP Server.close() returns undefined on Node 20.9.
      await new Promise<void>((resolve, reject) =>
        gateServer.close((err) => (err ? reject(err) : resolve()))
      )
    })
  }

  return {
    next: testSetup,
    getCollector: testSetup.skipped
      ? () => {
          throw new Error('OpenTelemetry test setup was skipped')
        }
      : setupCollector(testSetup.next),
  }
}

type HierSavedSpan = SavedSpan & { spans?: HierSavedSpan[] }
type SpanMatch = Omit<Partial<HierSavedSpan>, 'spans'> & { spans?: SpanMatch[] }

export async function expectTrace(
  collector: Collector,
  match: SpanMatch[],
  edgeOnly?: boolean,
  {
    includeBubbleSpans = false,
  }: {
    /**
     * Include spans marked `next.bubble` (e.g. next-server's
     * middleware-invoke `handleRequest` span), to match a hierarchy below them.
     */
    includeBubbleSpans?: boolean
  } = {}
) {
  // Extract expected http.target values from the match (including nested
  // spans) to filter out extra spans that may be generated in production mode
  // (e.g., RSC prefetch requests)
  const expectedTargets = new Set<string>()
  const collectTargets = (matches: SpanMatch[]) => {
    for (const m of matches) {
      const target = m.attributes?.['http.target'] as string | undefined
      if (target) {
        expectedTargets.add(target)
      }
      collectTargets(m.spans ?? [])
    }
  }
  collectTargets(match)

  await retry(async () => {
    const traces = (
      includeBubbleSpans ? collector.getAllSpans() : collector.getSpans()
    ).filter(
      (span) =>
        span.attributes?.['next.tooling.id'] === undefined &&
        ![
          'LoadComponents.loadRouteModule',
          'AppRouteRouteModule.loadUserland',
          'RouteModule.prepare',
          'Instrumentation.loadModule',
          'Instrumentation.register',
        ].includes(span.attributes?.['next.span_type'] as string)
    )

    const tree: HierSavedSpan[] = []
    const spansForTree: HierSavedSpan[] = traces.map((span) => ({
      ...span,
      spans: [],
    }))
    for (const span of spansForTree) {
      // for edge runtime with `next start` the nodejs runtime spans
      // will not be updated as the sandbox can't update spans across
      // node -> edge boundary, these spans also are not present when
      // deployed as next-server is not invoking edge functions there
      if (span.runtime === 'nodejs' && edgeOnly) {
        continue
      }

      const parent =
        !span.parentId || span.parentId === EXTERNAL.spanId
          ? null
          : spansForTree.find((s) => s.id === span.parentId)
      if (parent) {
        parent.spans.push(span)
      } else {
        tree.push(span)
      }
    }
    for (const span of spansForTree) {
      delete span.duration
      delete span.timestamp

      span.traceId =
        span.traceId === EXTERNAL.traceId ? span.traceId : '[trace-id]'
      span.parentId = span.parentId || undefined

      span.spans.sort((a, b) => {
        const nameDiff = a.name.localeCompare(b.name)
        if (nameDiff !== 0) {
          return nameDiff
        }
        const segmentDiff =
          (a.attributes?.['next.segment'] ?? '').localeCompare(
            b.attributes?.['next.segment'] ?? ''
          ) ?? 0
        if (segmentDiff !== 0) {
          return segmentDiff
        }
        return (
          (a.attributes?.['next.route'] ?? '').localeCompare(
            b.attributes?.['next.route'] ?? ''
          ) ?? 0
        )
      })
    }

    // Filter root spans to only those matching expected http.target values
    // (themselves or in their subtree, e.g. below a host span without one).
    // This prevents flakiness from extra spans in prod mode (RSC prefetch, etc.)
    const hasExpectedTarget = (span: HierSavedSpan): boolean => {
      const target = span.attributes?.['http.target'] as string | undefined
      return (
        Boolean(target && expectedTargets.has(target)) ||
        (span.spans ?? []).some(hasExpectedTarget)
      )
    }
    const filteredTree =
      expectedTargets.size > 0 ? tree.filter(hasExpectedTarget) : tree

    filteredTree.sort((a, b) => {
      const runtimeDiff = (a.runtime ?? '').localeCompare(b.runtime ?? '')
      if (runtimeDiff !== 0) {
        return runtimeDiff
      }
      return a.name.localeCompare(b.name)
    })

    expect(filteredTree).toMatchObject(match)
  })
}
