require('next/dist/build/adapter/setup-node-env.external')

const { createServer } = require('node:http')
const path = require('node:path')

const handlersByRoute = {
  '/static': require(path.join(__dirname, '.next/server/app/static/page.js'))
    .handler,
  '/isr': require(path.join(__dirname, '.next/server/app/isr/page.js')).handler,
}

createServer((req, res) => {
  const url = req.url || '/'
  const handler = handlersByRoute[url]
  if (!handler) {
    res.statusCode = 404
    res.end('Unknown route')
    return
  }

  const mode = req.headers['x-test-mode'] || 'v2-only'
  const minimalMode = req.headers['x-test-minimal-mode'] === '1'
  const shortCircuit = req.headers['x-test-short-circuit'] === '1'
  const called = []

  const makeHandler = (name) => async (cacheEntry, meta) => {
    called.push(name)
    res.setHeader('x-cache-callbacks', called.join(','))
    res.setHeader('x-cache-entry-meta-url', meta && meta.url ? meta.url : '')

    if (
      shortCircuit &&
      cacheEntry &&
      cacheEntry.value &&
      cacheEntry.value.kind === 'APP_PAGE'
    ) {
      res.setHeader('x-handled-by', name)
      res.end(cacheEntry.value.html.toUnchunkedString())
      return true
    }

    return false
  }

  const requestMeta = {
    minimalMode,
    relativeProjectDir: '.',
    initURL: `http://localhost${url}`,
    ...(mode === 'v2-only' || mode === 'both'
      ? { onCacheEntryV2: makeHandler('onCacheEntryV2') }
      : {}),
    ...(mode === 'v1-only' || mode === 'both'
      ? { onCacheEntry: makeHandler('onCacheEntry') }
      : {}),
  }

  Promise.resolve(handler(req, res, { requestMeta })).catch((err) => {
    console.error(err)
    if (!res.writableEnded) {
      res.statusCode = 500
      res.end('Handler failed')
    }
  })
}).listen(Number(process.env.PORT), () => {
  console.log('Adapter test server ready')
})
