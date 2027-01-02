import sentry from '@sentry/nextjs/config'

export default sentry.withSentryConfig(
  { productionBrowserSourceMaps: true },
  {
    bundleSizeOptimizations: { excludeTracing: true },
    release: { create: false, finalize: false },
    sourcemaps: { disable: true },
    telemetry: false,
    silent: true,
  }
)
