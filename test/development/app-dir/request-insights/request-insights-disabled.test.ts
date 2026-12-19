import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

describe('request insights disabled through config', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    overrideFiles: {
      'next.config.js': `module.exports = {
  distDir: 'build',
  cacheComponents: true,
  experimental: { requestInsights: false },
}
`,
    },
  })

  it('does not serve the endpoint', async () => {
    await next.render('/')
    const response = await next.fetch('/_next/development/request-insights')
    expect(response.status).toBe(404)
  })

  it('keeps HMR connected without including Request Insights in SYNC', async () => {
    const syncMessages: object[] = []
    await next.browser('/', {
      beforePageLoad(page) {
        return page.routeWebSocket(/\/_next\/hmr/, (client) => {
          const server = client.connectToServer()
          server.onMessage((message) => {
            if (typeof message === 'string') {
              const payload = JSON.parse(message)
              if (payload.type === 'sync') syncMessages.push(payload)
            }
            client.send(message)
          })
        })
      },
    })
    await retry(() => {
      expect(syncMessages.length).toBeGreaterThan(0)
      for (const sync of syncMessages) {
        expect(sync).not.toHaveProperty('requestInsights')
        expect(sync).not.toHaveProperty('requestInsightsResync')
      }
    })
  })
})
