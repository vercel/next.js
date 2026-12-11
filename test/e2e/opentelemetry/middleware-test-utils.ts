import { isNextStart } from 'e2e-utils'
import { retry } from 'next-test-utils'
import type { SavedSpan } from './instrumentation/constants'
import {
  EXTERNAL,
  expectTrace,
  setupOpenTelemetry,
} from './instrumentation-test-utils'

type MiddlewareTracingVariant = {
  name: string
  useDirectEntrypointHandler: boolean
  withParentSpan?: boolean
  coldTraceparent?: boolean
}

const middlewareTracingVariants = {
  default: { name: 'default', useDirectEntrypointHandler: false },
  'direct-entrypoints': {
    name: 'direct entrypoints',
    useDirectEntrypointHandler: true,
  },
  'parent-span': {
    name: 'direct entrypoints with parent span',
    useDirectEntrypointHandler: true,
    withParentSpan: true,
  },
  // Only the first request, with an incoming `traceparent`, in a fresh
  // process.
  'cold-traceparent': {
    name: 'direct entrypoints, cold request with traceparent',
    useDirectEntrypointHandler: true,
    coldTraceparent: true,
  },
} satisfies Record<string, MiddlewareTracingVariant>

export function describeMiddlewareTracing(
  runtime: 'edge' | 'nodejs',
  variant?: keyof typeof middlewareTracingVariants
) {
  const variants: MiddlewareTracingVariant[] = variant
    ? [middlewareTracingVariants[variant]]
    : Object.values(middlewareTracingVariants).filter(
        (entry) => isNextStart || !entry.useDirectEntrypointHandler
      )
  const describeVariants =
    !isNextStart &&
    variant &&
    middlewareTracingVariants[variant].useDirectEntrypointHandler
      ? describe.skip
      : describe

  describeVariants.each(variants)(
    'opentelemetry - middleware $name',
    ({
      useDirectEntrypointHandler,
      withParentSpan = false,
      coldTraceparent = false,
    }) => {
      describe(`${runtime} runtime`, () => {
        const {
          next: { next, skipped },
          getCollector,
        } = setupOpenTelemetry({
          useDirectEntrypointHandler,
          useNodeMiddleware: runtime === 'nodejs',
          withParentSpan,
        })

        if (skipped) {
          return
        }

        if (useDirectEntrypointHandler && runtime === 'edge') {
          it.skip('direct entrypoint handler is not implemented for edge runtime', () => {})
          return
        }

        if (useDirectEntrypointHandler) {
          // Runs first, in a fresh process: the first request reaches the
          // Node.js middleware, which registers `instrumentation.ts`.
          it('should trace instrumentation registration in the first middleware request', async () => {
            const res = await next.fetch(
              `/behind-middleware?id=${Math.random().toString(36).slice(2)}`,
              {
                headers: coldTraceparent
                  ? {
                      traceparent: `00-${EXTERNAL.traceId}-${EXTERNAL.spanId}-01`,
                    }
                  : {},
              }
            )
            expect(res.status).toBe(200)

            await retry(async () => {
              const spans = getCollector().getAllSpans()
              const byId = new Map(spans.map((span) => [span.id, span]))
              const [middlewareSpan] = spans.filter(
                (span) =>
                  span.attributes?.['next.span_type'] === 'Middleware.execute'
              )
              expect(middlewareSpan).toBeDefined()
              // The shared parent of the middleware span: the incoming
              // `traceparent` (not exported here), the host span, or, without
              // either, the root inserted by the middleware adapter, backdated
              // to cover registration. The middleware triggered registration, so
              // the lifecycle spans are its children.
              const parent = byId.get(middlewareSpan.parentId!)
              if (coldTraceparent) {
                expect(parent).toBeUndefined()
                expect(middlewareSpan).toMatchObject({
                  parentId: EXTERNAL.spanId,
                  traceId: EXTERNAL.traceId,
                })
              } else {
                expect(parent).toBeDefined()
                expect(parent!.attributes?.['next.span_type']).toBe(
                  withParentSpan ? undefined : 'Next.request'
                )
              }

              for (const [type, name] of [
                ['Instrumentation.loadModule', 'load instrumentation module'],
                ['Instrumentation.register', 'register instrumentation'],
              ]) {
                const lifecycleSpans = spans.filter(
                  (span) => span.attributes?.['next.span_type'] === type
                )
                expect(lifecycleSpans).toEqual([
                  expect.objectContaining({
                    name,
                    parentId: middlewareSpan.id,
                    traceId: middlewareSpan.traceId,
                    status: { code: 0 },
                  }),
                ])
                // The middleware span is backdated to cover registration.
                expect(middlewareSpan.timestamp!).toBeLessThanOrEqual(
                  lifecycleSpans[0].timestamp!
                )
                if (parent) {
                  expect(parent.timestamp!).toBeLessThanOrEqual(
                    middlewareSpan.timestamp!
                  )
                }
              }
            })
          })
        }

        if (coldTraceparent) {
          return
        }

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
              // The middleware and the render are siblings in a single trace,
              // under their shared parent.
              it('should trace middleware', async () => {
                await next.fetch('/behind-middleware', env.fetchInit)
                // Behind the host span, the direct entrypoints' spans are
                // exported without a runtime.
                const runtimeOf = (name: string) =>
                  withParentSpan ? {} : { runtime: name }
                const siblings = [
                  {
                    ...runtimeOf('nodejs'),
                    traceId: env.span.traceId,
                    name: 'GET /behind-middleware',
                    attributes: {
                      'http.method': 'GET',
                      'http.route': '/behind-middleware',
                      'http.status_code': 200,
                      'http.target': '/behind-middleware',
                      'next.route': '/behind-middleware',
                      'next.span_name': 'GET /behind-middleware',
                      'next.span_type': 'BaseServer.handleRequest',
                    },
                  },
                  {
                    ...runtimeOf(runtime),
                    traceId: env.span.traceId,
                    name: 'middleware GET',
                    attributes: {
                      'http.method': 'GET',
                      'http.target': '/behind-middleware',
                      'next.span_name': 'middleware GET',
                      'next.span_type': 'Middleware.execute',
                    },
                    status: { code: 0 },
                    spans: [],
                  },
                ]

                if (!useDirectEntrypointHandler) {
                  // next-server's middleware-invoke `handleRequest` span (marked
                  // `next.bubble`) is the shared parent.
                  await expectTrace(
                    getCollector(),
                    [
                      {
                        runtime: 'nodejs',
                        traceId: env.span.traceId,
                        parentId: env.span.rootParentId,
                        name: 'GET',
                        attributes: {
                          'http.method': 'GET',
                          'http.target': '/behind-middleware',
                          'next.bubble': true,
                          'next.span_name': 'GET',
                          'next.span_type': 'BaseServer.handleRequest',
                        },
                        spans: siblings,
                      },
                    ],
                    false,
                    { includeBubbleSpans: true }
                  )
                } else if (withParentSpan) {
                  // The middleware and the render are invoked separately: the
                  // active host span around the invocations is their shared
                  // parent, also over an incoming traceparent.
                  await expectTrace(getCollector(), [
                    {
                      traceId: '[trace-id]',
                      parentId: undefined,
                      name: 'GET /behind-middleware',
                      spans: siblings.map((span) => ({
                        ...span,
                        traceId: '[trace-id]',
                      })),
                    },
                  ])
                } else if (env.span.rootParentId) {
                  // Without a host span, an incoming traceparent is the shared
                  // parent.
                  await expectTrace(
                    getCollector(),
                    siblings.map((span) => ({
                      ...span,
                      parentId: env.span.rootParentId,
                    }))
                  )
                } else {
                  // Without any trace context, the middleware adapter inserts a
                  // root span for the request, the shared parent.
                  await expectTrace(getCollector(), [
                    {
                      runtime: 'nodejs',
                      traceId: env.span.traceId,
                      parentId: undefined,
                      name: 'GET',
                      attributes: {
                        'http.method': 'GET',
                        'http.target': '/behind-middleware',
                        'next.span_name': 'GET',
                        'next.span_type': 'Next.request',
                      },
                      status: { code: 0 },
                      spans: siblings,
                    },
                  ])

                  // The inserted root span covers the middleware and the render
                  // (the render emits it), and no span carries its
                  // `next-deferred` tracestate entry.
                  await retry(async () => {
                    const spans = getCollector().getAllSpans()
                    const roots = spans.filter(
                      (span) =>
                        span.attributes?.['next.span_type'] === 'Next.request'
                    )
                    expect(roots).toHaveLength(1)
                    const [root] = roots
                    const descendants: SavedSpan[] = []
                    const parents = new Set([root.id])
                    for (let added = true; added; ) {
                      added = false
                      for (const span of spans) {
                        if (
                          parents.has(span.parentId!) &&
                          !parents.has(span.id!)
                        ) {
                          parents.add(span.id!)
                          descendants.push(span)
                          added = true
                        }
                      }
                    }
                    expect(descendants.map((span) => span.name)).toEqual(
                      expect.arrayContaining([
                        'GET /behind-middleware',
                        'middleware GET',
                      ])
                    )
                    // Times in microseconds. The SDK records them with
                    // millisecond precision, so the same millisecond counts as
                    // covered.
                    for (const span of descendants) {
                      expect(span.timestamp!).toBeGreaterThan(
                        root.timestamp! - 1000
                      )
                      expect(span.timestamp! + span.duration!).toBeLessThan(
                        root.timestamp! + root.duration! + 1000
                      )
                    }
                    for (const span of spans) {
                      expect(
                        JSON.stringify(span.traceState ?? '')
                      ).not.toContain('next-deferred')
                    }
                  })
                }
              })

              // `Next.request` is only for requests that continue to a render:
              // a direct middleware response isn't wrapped in one.
              it.each([
                {
                  outcome: 'a direct middleware response',
                  query: 'direct',
                  status: 200,
                },
                {
                  outcome: 'a middleware redirect',
                  query: 'redirect',
                  status: 307,
                },
              ])(
                'should not insert a request span for $outcome',
                async ({ query, status }) => {
                  const res = await next.fetch(`/behind-middleware?${query}`, {
                    ...env.fetchInit,
                    redirect: 'manual',
                  })
                  expect(res.status).toBe(status)
                  if (query === 'direct') {
                    expect(await res.text()).toBe(
                      'direct response from middleware'
                    )
                  }

                  await retry(async () => {
                    const spans = getCollector().getAllSpans()
                    const middlewareSpans = spans.filter(
                      (span) =>
                        span.attributes?.['next.span_type'] ===
                        'Middleware.execute'
                    )
                    expect(middlewareSpans).toHaveLength(1)
                    const [middlewareSpan] = middlewareSpans
                    if (env.span.rootParentId && !withParentSpan) {
                      expect(middlewareSpan.traceId).toBe(EXTERNAL.traceId)
                    }
                    expect(
                      spans.filter(
                        (span) =>
                          span.attributes?.['next.span_type'] === 'Next.request'
                      )
                    ).toEqual([])
                    if (
                      useDirectEntrypointHandler &&
                      !withParentSpan &&
                      !env.span.rootParentId
                    ) {
                      // Invoked separately without any trace context: the
                      // request doesn't continue to a render, so the middleware
                      // span is the root.
                      expect(middlewareSpan.parentId).toBeUndefined()
                    }
                  })
                }
              )
            }
          )
        }
      })
    }
  )
}
