import { isReact18, nextTestSetup, isNextDev } from 'e2e-utils'
import { join } from 'path'

describe('react-current-version', () => {
  describe('Basics', () => {
    const { next, isTurbopack } = nextTestSetup({
      files: join(__dirname, 'app'),
    })

    it('should only render once in SSR', async () => {
      await next.render('/')
      expect([...next.cliOutput.matchAll(/__render__/g)].length).toBe(1)
    })

    it('no warnings for image related link props', async () => {
      await next.render('/')
      expect(next.cliOutput).not.toContain('Warning: Invalid DOM property')
      expect(next.cliOutput).not.toContain('Warning: React does not recognize')
    })

    it('hydrates correctly for normal page', async () => {
      const browser = await next.browser('/')
      expect(await browser.eval('window.didHydrate')).toBe(true)
      expect(await browser.elementById('react-dom-version').text()).toMatch(
        isReact18 ? /^18\./ : /^19\./
      )
    })

    it('useId() values should match on hydration', async () => {
      const $ = await next.render$('/use-id')
      const ssrId = $('#id').text()

      const browser = await next.browser('/use-id')
      const csrId = await browser.eval(
        'document.getElementById("id").innerText'
      )

      expect(ssrId).toEqual(csrId)
    })

    it('should contain dynamicIds in next data for dynamic imports', async () => {
      async function expectToContainPreload(page: string) {
        const $ = await next.render$(`/${page}`)
        const { dynamicIds } = JSON.parse($('#__NEXT_DATA__').html())

        if (isNextDev) {
          expect(
            dynamicIds.find((id: string) =>
              isTurbopack
                ? id.endsWith(
                    'components/foo.js [client] (ecmascript, next/dynamic entry)'
                  )
                : id === `pages/${page}.js -> ../components/foo`
            )
          ).toBeTruthy()
        } else {
          expect(dynamicIds.length).toBe(1)
        }
      }
      await expectToContainPreload('dynamic')
    })
  })
})
