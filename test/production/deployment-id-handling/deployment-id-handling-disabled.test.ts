import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'
import { join } from 'node:path'

describe('deployment-id-handling disabled', () => {
  const deploymentId = Date.now() + ''
  const { next } = nextTestSetup({
    files: join(__dirname, 'app'),
    disableAutoSkewProtection: true,
  })

  it('generates a build ID without a configured callback', async () => {
    const $ = await next.render$('/')
    const buildId = JSON.parse($('script#__NEXT_DATA__').html()!).buildId
    expect(buildId).toBeTruthy()
    expect(buildId).not.toBe('build-TfctsWXpff2fKS')
  })

  it.each([
    { urlPath: '/' },
    { urlPath: '/pages-edge' },
    { urlPath: '/from-app' },
    { urlPath: '/from-app/edge' },
  ])(
    'should not append dpl query to all assets for $urlPath',
    async ({ urlPath }) => {
      const $ = await next.render$(urlPath)

      expect($('#deploymentId').text()).not.toBe(deploymentId)

      const scripts = Array.from($('script'))
      expect(scripts.length).toBeGreaterThan(0)

      for (const script of scripts) {
        if (script.attribs.src) {
          expect(script.attribs.src).not.toContain('dpl=' + deploymentId)
        }
      }

      const links = Array.from($('link'))
      expect(links.length).toBeGreaterThan(0)

      for (const link of links) {
        if (link.attribs.href) {
          expect(link.attribs.href).not.toContain('dpl=' + deploymentId)
        }
      }

      const browser = await next.browser(urlPath)
      const requests = []

      browser.on('request', (req) => {
        requests.push(req.url())
      })

      await browser.elementByCss('#dynamic-import').click()

      await retry(() => expect(requests).not.toBeEmpty())

      try {
        expect(requests).toSatisfyAll(
          (item) => !item.includes('dpl=' + deploymentId)
        )
      } finally {
        require('console').error('requests', requests)
      }
    }
  )
})
