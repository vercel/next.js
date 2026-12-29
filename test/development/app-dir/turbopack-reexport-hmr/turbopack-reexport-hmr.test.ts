import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

const forwardedV2 = `
export const value = 'forwarded-v2'
export const replacement = 'replacement-v2'
`

const namespaceV2 = `
export const member = 'namespace-v2'
export const replacement = 'namespace-replacement-v2'
`

const selfAcceptedV2 = `
export function read() {
  return 'local-v2'
}

export { value } from './self-accepted-source'

if (import.meta.turbopackHot) {
  import.meta.turbopackHot.accept()
}
`

describe('Turbopack re-export HMR', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  it('updates forwarded exports and namespace members without stale values', async () => {
    const browser = await next.browser('/')

    expect(await browser.elementByCss('#forwarded').text()).toBe('forwarded-v1')
    expect(await browser.elementByCss('#namespace').text()).toBe('namespace-v1')

    await next.patchFile('lib/source.js', forwardedV2)
    await retry(async () => {
      expect(await browser.elementByCss('#forwarded').text()).toBe(
        'forwarded-v2'
      )
    })

    await next.patchFile('lib/namespace-source.js', namespaceV2)
    await retry(async () => {
      expect(await browser.elementByCss('#namespace').text()).toBe(
        'namespace-v2'
      )
    })

    expect(await browser.elementByCss('#forwarded').text()).not.toContain(
      'stale'
    )
    expect(await browser.elementByCss('#namespace').text()).not.toContain(
      'stale'
    )
  })

  it('updates a self-accepted module without re-exports on re-import', async () => {
    const browser = await next.browser('/')

    await browser.elementByCss('#import-simple').click()
    await retry(async () => {
      expect(await browser.elementByCss('#local').text()).toBe('simple-v1')
      expect(await browser.elementByCss('#fresh').text()).toBe('simple-v1')
    })

    await next.patchFile(
      'lib/self-accepted-simple.js',
      `
      export function read() {
        return 'simple-v2'
      }

      if (import.meta.turbopackHot) {
        import.meta.turbopackHot.accept()
      }
    `
    )
    await retry(async () => {
      await browser.elementByCss('#import-simple').click()
      expect(await browser.elementByCss('#local').text()).toBe('simple-v2')
      expect(await browser.elementByCss('#fresh').text()).toBe('simple-v2')
    })
  })

  it('updates a self-accepted module with re-exports on re-import', async () => {
    const browser = await next.browser('/')

    await browser.elementByCss('#import-again').click()
    await retry(async () => {
      expect(await browser.elementByCss('#local').text()).toBe('local-v1')
      expect(await browser.elementByCss('#fresh').text()).toBe('local-v1')
      expect(await browser.elementByCss('#reexport').text()).toBe(
        'self-accepted-reexport-v1'
      )
    })

    await next.patchFile('lib/self-accepted.js', selfAcceptedV2)
    await retry(async () => {
      await browser.elementByCss('#import-again').click()
      expect(await browser.elementByCss('#local').text()).toBe('local-v2')
      expect(await browser.elementByCss('#fresh').text()).toBe('local-v2')
      expect(await browser.elementByCss('#reexport').text()).toBe(
        'self-accepted-reexport-v1'
      )
    })

    await next.patchFile(
      'lib/self-accepted-source.js',
      `export const value = 'self-accepted-reexport-v2'`
    )
    await retry(async () => {
      await browser.elementByCss('#import-again').click()
      expect(await browser.elementByCss('#local').text()).toBe('local-v2')
      expect(await browser.elementByCss('#fresh').text()).toBe('local-v2')
      expect(await browser.elementByCss('#reexport').text()).toBe(
        'self-accepted-reexport-v2'
      )
    })
  })
})
