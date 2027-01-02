import type * as OpenTelemetryApi from 'next/dist/compiled/@opentelemetry/api'

let api: typeof OpenTelemetryApi

// Prefer the application's API version so its SDK and propagators remain in
// control. Edge bundles provide that dependency; Node retains the bundled
// fallback used by the Next tracer.
if (process.env.NEXT_RUNTIME === 'edge') {
  api =
    require('@opentelemetry/api') as typeof import('@opentelemetry/api') as typeof OpenTelemetryApi
} else {
  try {
    api =
      require('@opentelemetry/api') as typeof import('@opentelemetry/api') as typeof OpenTelemetryApi
  } catch {
    api =
      require('next/dist/compiled/@opentelemetry/api') as typeof import('next/dist/compiled/@opentelemetry/api')
  }
}

// Shared internal backend for request tracing and deferred span reporting.
// Resolve lazily: wrapping an operation before registration must not fix its
// provider to the no-op implementation. Cache by `(provider, getTracer,
// delegate)` so warm traced requests avoid allocating a fresh ProxyTracer on
// every span while invalidating immediately if the global TracerProvider
// changes or `provider.getTracer` is patched (for example by
// `extendTracerProviderForCacheComponents`). Always acquire the tracer through
// `api.trace.getTracer` so provider-level instrumentation wrappers apply.
let cachedProvider: unknown
let cachedGetTracer: unknown
let cachedDelegate: unknown
let cachedTracer: OpenTelemetryApi.Tracer | undefined

export function getTracerInstance(): OpenTelemetryApi.Tracer {
  const provider = api.trace.getTracerProvider() as {
    getTracer?: unknown
    getDelegate?: () => OpenTelemetryApi.TracerProvider | undefined
  }
  const getTracerFn = provider.getTracer
  const delegate =
    typeof provider.getDelegate === 'function'
      ? provider.getDelegate()
      : undefined
  if (
    provider === cachedProvider &&
    getTracerFn === cachedGetTracer &&
    delegate === cachedDelegate &&
    cachedTracer !== undefined
  ) {
    return cachedTracer
  }
  const tracer = api.trace.getTracer('next.js', process.env.__NEXT_VERSION)
  cachedProvider = provider
  cachedGetTracer = getTracerFn
  cachedDelegate = delegate
  cachedTracer = tracer
  return tracer
}

export { api }
