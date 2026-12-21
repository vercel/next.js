// @ts-check

const { once } = require('events')
const { readFileSync } = require('fs')

/** @type {import('next').default} */
// @ts-ignore: missing interopDefault
const next = require('next')

const { join } = require('path')
const { parse } = require('url')

const dev = process.env.NODE_ENV !== 'production'
const dir = __dirname
const useHttps = process.env.USE_HTTPS === 'true'
const { createServer } = require(useHttps ? 'https' : 'http')

const httpOptions = {
  key: readFileSync(join(__dirname, 'ssh/localhost-key.pem')),
  cert: readFileSync(join(__dirname, 'ssh/localhost.pem')),
}

process.on('unhandledRejection', (err) => {
  console.error('unhandledRejection:', err)
})

async function main() {
  // Keep the port bound while Next prepares so another test can't claim it.
  const server = createServer(httpOptions)
  server.listen(Number(process.env.PORT || 0))
  await once(server, 'listening')
  const { port } = server.address()
  const hostname = 'localhost'
  const protocol = useHttps ? 'https' : 'http'

  const app = next({ dev, hostname, port, dir })
  const handleNextRequests = app.getRequestHandler()

  await app.prepare()

  server.on('request', async (req, res) => {
    if (/\/_next\//.test(req.url)) {
      return handleNextRequests(req, res)
    }

    if (req.url === '/no-query') {
      return app.render(req, res, '/no-query')
    }

    if (req.url === '/unhandled-rejection') {
      Promise.reject(new Error('unhandled rejection'))
      return res.end('ok')
    }

    if (/\/asset(?:\?|$)/.test(req.url)) {
      if (/setAssetPrefix/.test(req.url)) {
        app.setAssetPrefix(`http://127.0.0.1:${port}`)
      } else if (/setEmptyAssetPrefix/.test(req.url)) {
        app.setAssetPrefix('')
      } else {
        app.setAssetPrefix('')
      }
    }

    if (/test-index-hmr/.test(req.url)) {
      return app.render(req, res, '/index')
    }

    if (/dashboard/.test(req.url)) {
      return app.render(req, res, '/dashboard')
    }

    if (/static\/hello\.text/.test(req.url)) {
      return app.render(req, res, '/static/hello.text')
    }

    if (/no-slash/.test(req.url)) {
      try {
        await app.render(req, res, 'dashboard')
      } catch (err) {
        res.end(err.message)
      }
    }

    if (/custom-url-with-request-handler/.test(req.url)) {
      return handleNextRequests(req, res, parse('/dashboard', true))
    }

    if (/legacy-methods\/log-error-with-original-stack/.test(req.url)) {
      try {
        await app.logErrorWithOriginalStack(
          new Error('custom server logErrorWithOriginalStack test'),
          'warning'
        )
      } catch {}
      res.end('ok')
      return
    }

    if (/legacy-methods\/log-error/.test(req.url)) {
      app.logError(new Error('custom server logError test'))
      res.end('ok')
      return
    }

    if (/legacy-methods\/revalidate/.test(req.url)) {
      try {
        await app.revalidate({ urlPath: '/', headers: {}, opts: {} })
      } catch (err) {
        res.statusCode = 500
        res.end(err.stack)
        return
      }
      res.end('ok')
      return
    }

    if (/legacy-methods\/render-to-html/.test(req.url)) {
      try {
        const html = await app.renderToHTML(req, res, '/dynamic-dashboard', {
          q: '1',
        })
        res.end(html)
      } catch (err) {
        res.end(err.message)
      }
      return
    }

    if (/legacy-methods\/render404/.test(req.url)) {
      try {
        await app.render404(req, res, parse('/__non_existent__?q=1', true))
      } catch (err) {
        res.end(err.message)
      }
      return
    }

    if (/legacy-methods\/render-error-to-html/.test(req.url)) {
      try {
        res.statusCode = 500
        const html = await app.renderErrorToHTML(
          new Error('kaboom'),
          req,
          res,
          '/dashboard',
          { q: '1' }
        )
        res.end(html)
      } catch (err) {
        res.end(err.message)
      }
      return
    }

    if (/legacy-methods\/render-error/.test(req.url)) {
      try {
        res.statusCode = 500
        await app.renderError(new Error('kaboom'), req, res, '/dashboard', {
          q: '1',
        })
      } catch (err) {
        res.end(err.message)
      }
      return
    }

    handleNextRequests(req, res)
  })

  console.log(`- Local: ${protocol}://${hostname}:${port}`)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
