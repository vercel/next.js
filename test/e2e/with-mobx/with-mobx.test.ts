import { FileRef, nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'
import { join } from 'path'

const exampleDir = join(__dirname, '../../../examples/with-mobx')

describe('with-mobx', () => {
  const { next } = nextTestSetup({
    files: {
      pages: new FileRef(join(__dirname, 'pages')),
      'components/StoreProvider.js': new FileRef(
        join(exampleDir, 'components/StoreProvider.js')
      ),
      'store.js': new FileRef(join(exampleDir, 'store.js')),
    },
    dependencies: {
      mobx: '^6.6.1',
      'mobx-react-lite': '^3.4.0',
      react: '^18.2.0',
      'react-dom': '^18.2.0',
    },
  })

  it('hydrates the initial state during server rendering', async () => {
    const $ = await next.render$('/')
    expect($('#store-value').text()).toBe('1000')
  })

  it('preserves client state on rerenders and hydrates changed page data', async () => {
    const browser = await next.browser('/')
    expect(await browser.elementById('store-value').text()).toBe('1000')

    await browser.elementById('update-store').click()
    await retry(async () => {
      expect(await browser.elementById('store-value').text()).toBe('2000')
    })

    await browser.elementById('rerender').click()
    await retry(async () => {
      expect(await browser.elementById('rerender').text()).toBe('Rerender 1')
    })
    expect(await browser.elementById('store-value').text()).toBe('2000')

    await browser.elementById('update-initial-state').click()
    await retry(async () => {
      expect(await browser.elementById('store-value').text()).toBe('3000')
    })
  })
})
