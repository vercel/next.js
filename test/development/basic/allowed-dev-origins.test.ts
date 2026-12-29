import http from 'http'
import net from 'net'
import os from 'os'
import { join } from 'path'
import { FileRef, NextInstance, nextTestSetup } from 'e2e-utils'
import { fetchViaHTTP, fetchViaRawHttp, findPort, retry } from 'next-test-utils'

async function createHostServer() {
  const server = http.createServer((req, res) => {
    res.end(`
      <html>
        <head>
          <title>testing cross-site</title> 
        </head>
        <body></body>
      </html>
    `)
  })

  const port = await findPort()
  await new Promise<void>((res) => {
    server.listen(port, () => res())
  })

  return {
    server,
    port,
  }
}

// A host that is neither loopback nor allowlisted, for header-only requests.
const NON_LOOPBACK_HOST = '192.168.0.10'

const bundledAllowedDevOriginsDoc =
  'node_modules/next/dist/docs/app/api-reference/config/next-config-js/allowedDevOrigins.md'

// The dev server listens on all interfaces in tests, so it can also be opened
// through a non-loopback address of this machine. Browsers send that address
// as the page's origin, which is neither loopback nor allowlisted.
function getNonLoopbackAddress(): string {
  for (const addresses of Object.values(os.networkInterfaces())) {
    for (const address of addresses ?? []) {
      if (address.family === 'IPv4' && !address.internal) {
        return address.address
      }
    }
  }
  throw new Error('Expected a non-loopback IPv4 address for this machine')
}

// Sends a WebSocket upgrade request and resolves with the raw response head.
function requestWebSocketUpgrade(
  appPort: string | number,
  path: string,
  origin: string
): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(Number(appPort), '127.0.0.1', () => {
      socket.write(
        [
          `GET ${path} HTTP/1.1`,
          `Host: 127.0.0.1:${appPort}`,
          'Connection: Upgrade',
          'Upgrade: websocket',
          'Sec-WebSocket-Version: 13',
          'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
          `Origin: ${origin}`,
          '',
          '',
        ].join('\r\n')
      )
    })
    let response = ''
    socket.setEncoding('utf8')
    socket.on('data', (chunk) => {
      response += chunk
    })
    socket.on('end', () => resolve(response))
    socket.on('close', () => resolve(response))
    socket.on('error', reject)
  })
}

function withBasePath(basePath: string, path: string) {
  return `${basePath}${path}`
}

function getImageOptimizerPath(basePath: string) {
  return withBasePath(
    basePath,
    `/_next/image?url=${encodeURIComponent(withBasePath(basePath, '/image.png'))}&w=256&q=75`
  )
}

function requestInternalDevScript(
  appPort: string | number,
  basePath: string,
  options: { referer?: string } = {}
) {
  // Global fetch computes the Sec-Fetch-* headers itself and overrides user
  // values, so these requests use a raw HTTP request.
  return fetchViaRawHttp(
    appPort,
    withBasePath(basePath, '/_next/static/chunks/pages/_app.js'),
    {
      headers: {
        ...(options.referer ? { referer: options.referer } : {}),
        'sec-fetch-mode': 'no-cors',
        'sec-fetch-site': 'cross-site',
      },
    }
  )
}

function requestInternalDevMiddleware(
  appPort: string | number,
  basePath: string,
  origin: string
) {
  return fetchViaHTTP(
    appPort,
    withBasePath(basePath, '/__nextjs_disable_dev_indicator'),
    undefined,
    {
      method: 'POST',
      headers: {
        origin,
      },
    }
  )
}

async function expectBlockedDevResourceMessage(
  next: NextInstance,
  options: {
    resourcePath: string
    source?: string
    suggestionHost?: string
    unknownSource?: true
    opaqueOrigin?: true
  }
) {
  // I/O may not be flushed immediately, so retry until we see the message in the output.
  await retry(() => {
    expect(next.cliOutput).toContain(options.resourcePath)
  })
  const output = next.cliOutput
  expect(output).toContain(
    'Cross-origin access to Next.js dev resources is blocked by default for safety.'
  )
  expect(output).toContain(bundledAllowedDevOriginsDoc)

  if (options.opaqueOrigin) {
    expect(output).toContain('from a privacy-sensitive or opaque origin')
    expect(output).not.toContain("allowedDevOrigins: ['null']")
    return
  }

  if (options.unknownSource) {
    expect(output).toContain('from an unknown source')
    expect(output).toContain(
      'This request did not include an allowlistable source host.'
    )
    return
  }

  expect(output).toContain(`from "${options.source}"`)
  expect(output).toContain(
    'To allow this host in development, add it to "allowedDevOrigins" in next.config.js and restart the dev server:'
  )
  expect(output).toContain(
    `allowedDevOrigins: ['${options.suggestionHost ?? options.source}']`
  )
}

describe.each(['', '/docs'])(
  'allowed-dev-origins, basePath: %p',
  (basePath: string) => {
    describe('default blocking', () => {
      const { next } = nextTestSetup({
        files: {
          pages: new FileRef(join(__dirname, 'misc/pages')),
          public: new FileRef(join(__dirname, 'misc/public')),
        },
        nextConfig: {
          basePath,
        },
      })

      beforeAll(async () => {
        // render 404 page to generate
        // "/_next/static/chunks/pages/_app.js"
        // we need this because not found static assets
        // served as plain text 404 instead of HTML.
        await next.render(withBasePath(basePath, '/404'))

        await retry(async () => {
          // make sure host server is running
          const res = await fetchViaHTTP(
            next.appPort,
            withBasePath(basePath, '/_next/static/chunks/pages/_app.js')
          )
          expect(res.status).toBe(200)
        })
      })

      it('should block WebSocket from cross-site', async () => {
        const { server, port } = await createHostServer()
        try {
          const websocketSnippet = `(() => {
              const statusEl = document.createElement('p')
              statusEl.id = 'status'
              document.querySelector('body').appendChild(statusEl)
  
              const ws = new WebSocket("${next.url}${withBasePath(basePath, '/_next/hmr')}")
              
              ws.addEventListener('error', (err) => {
                statusEl.innerText = 'error'
              })
              ws.addEventListener('open', () => {
                statusEl.innerText = 'connected'
              })
            })()`

          const browser = await next.browser('/about', {
            baseUrl: `http://127.0.0.1:${port}`,
            permissions: ['local-network-access'],
          })

          // ensure different host is blocked
          await browser.get(`https://example.vercel.sh/`)
          await browser.eval(websocketSnippet)
          await retry(async () => {
            expect(await browser.elementByCss('#status').text()).toBe('error')
          })

          await expectBlockedDevResourceMessage(next, {
            resourcePath: withBasePath(basePath, '/_next/hmr'),
            source: 'example.vercel.sh',
          })
        } finally {
          server.close()
        }
      })

      it('should block loading scripts from cross-site', async () => {
        const port = await findPort()

        const nonLoopbackRes = await requestInternalDevScript(
          next.appPort,
          basePath,
          {
            referer: `http://${NON_LOOPBACK_HOST}:${port}/about`,
          }
        )
        expect(nonLoopbackRes.status).toBe(403)

        const differentHostRes = await requestInternalDevScript(
          next.appPort,
          basePath,
          {
            referer: 'https://example.vercel.sh/about',
          }
        )
        expect(differentHostRes.status).toBe(403)

        await expectBlockedDevResourceMessage(next, {
          resourcePath: withBasePath(
            basePath,
            '/_next/static/chunks/pages/_app.js'
          ),
          source: 'example.vercel.sh',
        })
      })

      it('should block loading internal middleware from cross-site', async () => {
        const port = await findPort()

        const nonLoopbackRes = await requestInternalDevMiddleware(
          next.appPort,
          basePath,
          `http://${NON_LOOPBACK_HOST}:${port}`
        )
        expect(nonLoopbackRes.status).toBe(403)

        const differentHostRes = await requestInternalDevMiddleware(
          next.appPort,
          basePath,
          'https://example.vercel.sh'
        )
        expect(differentHostRes.status).toBe(403)

        await expectBlockedDevResourceMessage(next, {
          resourcePath: withBasePath(
            basePath,
            '/__nextjs_disable_dev_indicator'
          ),
          source: 'example.vercel.sh',
        })
      })

      it('should reject blocked WebSocket upgrades with an HTTP 403 response', async () => {
        const response = await requestWebSocketUpgrade(
          next.appPort,
          withBasePath(basePath, '/_next/hmr'),
          'https://example.vercel.sh'
        )
        expect(response).toMatch(/^HTTP\/1\.1 403 Forbidden\r\n/)
      })

      it('should connect HMR when the dev server is opened at 127.0.0.1', async () => {
        const browser = await next.browser(withBasePath(basePath, '/about'), {
          baseUrl: `http://127.0.0.1:${next.appPort}`,
        })

        await retry(async () => {
          const logs = await browser.log()
          expect(logs).toContainEqual({
            source: 'log',
            message: '[HMR] connected',
          })
        })
        expect(await browser.eval('window.__NEXT_HYDRATED')).toBe(true)
        expect(next.cliOutput).not.toContain('from "127.0.0.1"')
      })

      it('should allow dev WebSocket from a page served on another loopback port', async () => {
        const { server, port } = await createHostServer()
        try {
          const browser = await next.browser('/about', {
            baseUrl: `http://127.0.0.1:${port}`,
            permissions: ['local-network-access'],
          })
          await browser.eval(`(() => {
            const statusEl = document.createElement('p')
            statusEl.id = 'status'
            document.querySelector('body').appendChild(statusEl)

            const ws = new WebSocket("${next.url}${withBasePath(basePath, '/_next/hmr')}")

            ws.addEventListener('error', () => {
              statusEl.innerText = 'error'
            })
            ws.addEventListener('open', () => {
              statusEl.innerText = 'connected'
            })
          })()`)
          await retry(async () => {
            expect(await browser.elementByCss('#status').text()).toBe(
              'connected'
            )
          })
        } finally {
          server.close()
        }
      })

      it('should allow requests from loopback IP origins', async () => {
        const port = await findPort()

        for (const host of ['127.0.0.1', '[::1]']) {
          const middlewareRes = await requestInternalDevMiddleware(
            next.appPort,
            basePath,
            `http://${host}:${port}`
          )
          expect(middlewareRes.status).toBe(204)

          const scriptRes = await requestInternalDevScript(
            next.appPort,
            basePath,
            { referer: `http://${host}:${port}/about` }
          )
          expect(scriptRes.status).toBe(200)
        }

        expect(next.cliOutput).not.toContain('from "127.0.0.1"')
        expect(next.cliOutput).not.toContain('from "[::1]"')
      })

      it('should log a browser console error when the HMR connection is blocked', async () => {
        const host = getNonLoopbackAddress()
        const browser = await next.browser(withBasePath(basePath, '/about'), {
          baseUrl: `http://${host}:${next.appPort}`,
        })

        await retry(async () => {
          const logs = await browser.log()
          const errors = logs.filter(
            (log) =>
              log.source === 'error' &&
              log.message.includes('allowedDevOrigins')
          )
          expect(errors).toHaveLength(1)
          expect(errors[0].message).toContain(`"${host}"`)
          expect(errors[0].message).toContain(bundledAllowedDevOriginsDoc)
        })

        await expectBlockedDevResourceMessage(next, {
          resourcePath: withBasePath(basePath, '/_next/hmr'),
          source: host,
        })
      })

      it('should allow requests from multi-level localhost subdomains', async () => {
        const res = await requestInternalDevMiddleware(
          next.appPort,
          basePath,
          'https://sub.app.localhost'
        )
        expect(res.status).not.toBe(403)
      })
      it('should allow same-site requests without an origin header', async () => {
        const res = await fetchViaHTTP(
          next.appPort,
          withBasePath(basePath, '/_next/static/chunks/pages/_app.js')
        )
        expect(res.status).toBe(200)
      })
    })

    describe('configured but not allowlisted origins', () => {
      const { next } = nextTestSetup({
        files: {
          pages: new FileRef(join(__dirname, 'misc/pages')),
          public: new FileRef(join(__dirname, 'misc/public')),
        },
        nextConfig: {
          basePath,
          allowedDevOrigins: [NON_LOOPBACK_HOST],
        },
      })

      beforeAll(async () => {
        await next.render(withBasePath(basePath, '/404'))

        await retry(async () => {
          const res = await fetchViaHTTP(
            next.appPort,
            withBasePath(basePath, '/_next/static/chunks/pages/_app.js')
          )
          expect(res.status).toBe(200)
        })
      })

      it('should block websocket requests from configured but non-allowlisted hosts', async () => {
        const { server, port } = await createHostServer()
        try {
          const websocketSnippet = `(() => {
              const statusEl = document.createElement('p')
              statusEl.id = 'status'
              document.querySelector('body').appendChild(statusEl)

              const ws = new WebSocket("${next.url}${withBasePath(basePath, '/_next/hmr')}")

              ws.addEventListener('error', () => {
                statusEl.innerText = 'error'
              })
              ws.addEventListener('open', () => {
                statusEl.innerText = 'connected'
              })
            })()`

          const browser = await next.browser('/about', {
            baseUrl: `http://127.0.0.1:${port}`,
            permissions: ['local-network-access'],
          })
          await browser.get(`https://example.vercel.sh/`)
          await browser.eval(websocketSnippet)
          await retry(async () => {
            expect(await browser.elementByCss('#status').text()).toBe('error')
          })
        } finally {
          server.close()
        }
      })

      it('should block no-cors requests from configured but non-allowlisted hosts', async () => {
        const res = await requestInternalDevScript(next.appPort, basePath, {
          referer: 'https://example.vercel.sh/about',
        })
        expect(res.status).toBe(403)
      })
    })

    describe('configured allowed origins', () => {
      const { next } = nextTestSetup({
        files: {
          pages: new FileRef(join(__dirname, 'misc/pages')),
          public: new FileRef(join(__dirname, 'misc/public')),
        },
        nextConfig: {
          basePath,
          allowedDevOrigins: [NON_LOOPBACK_HOST, 'example.vercel.sh'],
          experimental: { requestInsights: true },
        },
      })

      beforeAll(async () => {
        // render 404 page to generate
        // "/_next/static/chunks/pages/_app.js"
        // since we haven't built any paths by this point
        // causing this chunk to not be written to disk yet
        await next.render(withBasePath(basePath, '/404'))

        await retry(async () => {
          // make sure host server is running
          const res = await fetchViaHTTP(
            next.appPort,
            withBasePath(basePath, '/_next/static/chunks/pages/_app.js')
          )
          expect(res.status).toBe(200)
        })
      })

      it('streams Request Insights on the HMR route from a configured dev origin', async () => {
        // Serve the page locally at an explicitly configured origin. The WebSocket
        // still goes to the real dev server with the browser's normal Origin.
        const origin = 'https://example.vercel.sh'
        const browser = await next.browser('/about', {
          baseUrl: origin,
          permissions: ['local-network-access'],
          beforePageLoad: async (page) => {
            await page.route(`${origin}/about`, (route) =>
              route.fulfill({
                contentType: 'text/html',
                body: '<!doctype html><html><body></body></html>',
              })
            )
          },
        })
        await browser.eval(
          (url: string) => {
            const socket = new WebSocket(url)
            socket.addEventListener('message', ({ data }) => {
              if (typeof data !== 'string') return
              const message = JSON.parse(data)
              if (
                message.type === 'sync' &&
                Array.isArray(message.requestInsights?.requests)
              ) {
                document.body.dataset.insightsSync = 'received'
              }
              if (
                message.type === 'requestInsightsWindowUpdate' &&
                message.insight.url?.endsWith('/about')
              ) {
                document.body.dataset.insightsUpdate = 'received'
              }
            })
          },
          `${next.url}${withBasePath(basePath, '/_next/hmr')}`
        )
        await retry(async () => {
          expect(
            await browser.eval(() => document.body.dataset.insightsSync)
          ).toBe('received')
        })
        expect(
          (await next.fetch(withBasePath(basePath, '/about'))).status
        ).toBe(200)
        await retry(async () => {
          expect(
            await browser.eval(() => document.body.dataset.insightsUpdate)
          ).toBe('received')
        })
      })

      it('should allow dev WebSocket from configured cross-site', async () => {
        const { server, port } = await createHostServer()
        try {
          const websocketSnippet = `(() => {
              const statusEl = document.createElement('p')
              statusEl.id = 'status'
              document.querySelector('body').appendChild(statusEl)
  
              const ws = new WebSocket("${next.url}${withBasePath(basePath, '/_next/hmr')}")
              
              ws.addEventListener('error', (err) => {
                statusEl.innerText = 'error'
              })
              ws.addEventListener('open', () => {
                statusEl.innerText = 'connected'
              })
            })()`

          // ensure direct port with mismatching port is allowed when configured
          const browser = await next.browser('/about', {
            baseUrl: `http://127.0.0.1:${port}`,
            permissions: ['local-network-access'],
          })
          await browser.eval(websocketSnippet)
          await retry(async () => {
            expect(await browser.elementByCss('#status').text()).toBe(
              'connected'
            )
          })

          // ensure different host is allowed when configured
          await browser.get(`https://example.vercel.sh/`)
          await browser.eval(websocketSnippet)
          await retry(async () => {
            expect(await browser.elementByCss('#status').text()).toBe(
              'connected'
            )
          })
        } finally {
          server.close()
        }
      })

      it('should allow loading scripts from configured cross-site', async () => {
        const port = await findPort()

        const configuredHostRes = await requestInternalDevScript(
          next.appPort,
          basePath,
          {
            referer: `http://${NON_LOOPBACK_HOST}:${port}/about`,
          }
        )
        expect(configuredHostRes.status).toBe(200)

        const differentHostRes = await requestInternalDevScript(
          next.appPort,
          basePath,
          {
            referer: 'https://example.vercel.sh/about',
          }
        )
        expect(differentHostRes.status).toBe(200)
      })

      it('should block no-cors requests without a referer even when origins are configured', async () => {
        const res = await requestInternalDevScript(next.appPort, basePath)
        expect(res.status).toBe(403)

        await expectBlockedDevResourceMessage(next, {
          resourcePath: withBasePath(
            basePath,
            '/_next/static/chunks/pages/_app.js'
          ),
          unknownSource: true,
        })
      })

      it('should allow loading internal middleware from configured cross-site', async () => {
        const port = await findPort()

        const configuredHostRes = await requestInternalDevMiddleware(
          next.appPort,
          basePath,
          `http://${NON_LOOPBACK_HOST}:${port}`
        )
        expect(configuredHostRes.status).toBe(204)

        const differentHostRes = await requestInternalDevMiddleware(
          next.appPort,
          basePath,
          'https://example.vercel.sh'
        )
        expect(differentHostRes.status).toBe(204)
      })

      it('should load images regardless of allowed origins', async () => {
        const { server, port } = await createHostServer()
        try {
          const browser = await next.browser('/about', {
            baseUrl: `http://127.0.0.1:${port}`,
            permissions: ['local-network-access'],
          })

          const imageSnippet = `(() => {
            const statusEl = document.createElement('p')
            statusEl.id = 'status'
            document.querySelector('body').appendChild(statusEl)

            const image = document.createElement('img')
            image.src = "${next.url}${getImageOptimizerPath(basePath)}"
            document.querySelector('body').appendChild(image)
            image.onload = () => {
              statusEl.innerText = 'OK'
            }
            image.onerror = () => {
              statusEl.innerText = 'Unauthorized'
            }
          })()`

          await browser.eval(imageSnippet)

          await retry(async () => {
            expect(await browser.elementByCss('#status').text()).toBe('OK')
          })
        } finally {
          server.close()
        }
      })

      it('blocks cross-site requests from privacy-sensitive origins', async () => {
        const server = http.createServer((req, res) => {
          res.appendHeader('Content-Security-Policy', 'sandbox allow-scripts')
          res.end(`
            <html>
              <head>
                <title>testing cross-site privacy-sensitive</title> 
              </head>
              <body>
                <script>
                  (() => {
                    const statusEl = document.createElement('p')
                    statusEl.id = 'status'
                    document.querySelector('body').appendChild(statusEl)
        
                    const ws = new WebSocket("${next.url}${withBasePath(basePath, '/_next/hmr')}")
                    
                    ws.addEventListener('error', (err) => {
                      statusEl.innerText = 'error'
                    })
                    ws.addEventListener('open', () => {
                      statusEl.innerText = 'connected'
                    })
                  })()
                </script>
              </body>
            </html>
          `)
        })

        const port = await findPort()
        await new Promise<void>((res) => {
          server.listen(port, () => res())
        })

        try {
          const browser = await next.browser('/', {
            baseUrl: `http://127.0.0.1:${port}`,
            permissions: ['local-network-access'],
          })

          await retry(async () => {
            expect(await browser.elementByCss('#status').text()).toBe('error')
          })

          await expectBlockedDevResourceMessage(next, {
            resourcePath: withBasePath(basePath, '/_next/hmr'),
            opaqueOrigin: true,
          })
        } finally {
          await new Promise<void>((res) => {
            server.close(() => {
              res()
            })
          })
        }
      })
    })
  }
)
