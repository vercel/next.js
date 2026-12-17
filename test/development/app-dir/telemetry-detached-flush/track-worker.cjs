// Let .env supply the opt-out instead of overriding it with an empty shell value.
if (process.env.NEXT_TELEMETRY_DISABLED === '') {
  delete process.env.NEXT_TELEMETRY_DISABLED
}

if (process.argv.some((arg) => arg.endsWith('detached-flush.js'))) {
  require('fs').writeFileSync('flush-worker-started', '')
}

const localCollector = process.env.NEXT_TEST_TELEMETRY_COLLECTOR
if (localCollector) {
  const fetch = globalThis.fetch
  globalThis.fetch = (url, options) => {
    if (url !== 'https://telemetry.nextjs.org/api/v1/record') {
      return fetch(url, options)
    }
    if (!process.argv[1]?.endsWith('detached-flush.js')) {
      return Promise.resolve(new Response(null, { status: 204 }))
    }
    // The test releases this request only after the CLI exits. Don't let the
    // normal upload timeout release it first on a slow runner.
    return fetch(localCollector, { ...options, signal: undefined })
  }
}
