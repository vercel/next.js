import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'
import type { Playwright } from 'next-webdriver'
import type { Page } from 'playwright'

describe('use-worker', () => {
  const { next, isNextDev } = nextTestSetup({
    files: __dirname,
  })

  async function run(browser: Playwright, id: string): Promise<string> {
    await browser.elementByCss(`#${id}`).click()
    let output = ''
    await retry(async () => {
      output = await browser.elementByCss(`#${id}-output`).text()
      expect(output).toMatch(/^(resolved|rejected): /)
    })
    return output
  }

  it('should run the functions of a "use worker" module in a web worker', async () => {
    const browser = await next.browser('/')

    expect(await run(browser, 'where-am-i')).toBe('resolved: "worker"')
  })

  it('should support the different ways of exporting an async function', async () => {
    const browser = await next.browser('/')

    expect(await run(browser, 'add')).toBe('resolved: 3')
    expect(await run(browser, 'fibonacci')).toBe('resolved: 6765')
    expect(await run(browser, 'renamed')).toBe('resolved: 2')
    expect(await run(browser, 'default')).toBe('resolved: 42')
  })

  it('should match concurrent calls with their results', async () => {
    const browser = await next.browser('/')

    expect(await run(browser, 'concurrent')).toBe('resolved: [3,6,7]')
  })

  it('should use one worker for all calls into a module', async () => {
    const browser = await next.browser('/')

    // The count is module state. It only adds up when every call ends up in
    // the same instance of the module.
    expect(await run(browser, 'increment')).toBe('resolved: 1')
    expect(await run(browser, 'increment')).toBe('resolved: 2')
    expect(await run(browser, 'get-count')).toBe('resolved: 2')
  })

  it('should start the worker of a module on the first call into it', async () => {
    let page!: Page
    const browser = await next.browser('/', {
      beforePageLoad(p) {
        page = p
      },
    })
    expect(page.workers()).toHaveLength(0)

    await run(browser, 'add')
    expect(page.workers()).toHaveLength(1)

    // Another function of the same module.
    await run(browser, 'fibonacci')
    expect(page.workers()).toHaveLength(1)

    // A function of another module.
    await run(browser, 'increment')
    expect(page.workers()).toHaveLength(2)
  })

  it('should pass arguments and return values with the structured clone algorithm', async () => {
    const browser = await next.browser('/')

    expect(await run(browser, 'round-trip')).toBe(
      'resolved: {"isMap":true,"epoch":"1970-01-01T00:00:00.000Z"}'
    )
  })

  it('should reject with the error that the function throws', async () => {
    const browser = await next.browser('/')

    expect(await run(browser, 'throw')).toBe(
      'rejected: RangeError: out of range'
    )
  })

  it('should reject when an argument can not be cloned', async () => {
    const browser = await next.browser('/')

    expect(await run(browser, 'uncloneable')).toMatch(
      /^rejected: DataCloneError: /
    )
    // The worker is still usable afterwards.
    expect(await run(browser, 'where-am-i')).toBe('resolved: "worker"')
  })

  it('should not block the main thread', async () => {
    const browser = await next.browser('/')

    expect(await run(browser, 'blocking')).toBe(
      'resolved: {"stayedResponsive":true}'
    )
  })

  it('should run the functions in place on the server', async () => {
    const $ = await next.render$('/server')

    expect($('#where-am-i').text()).toBe('server')
    expect($('#add').text()).toBe('3')
    expect($('#inline-where-am-i').text()).toBe('server')
    expect($('#inline-closure').text()).toBe('42')
  })

  it('should work in the pages router', async () => {
    const browser = await next.browser('/pages-router')

    expect(await run(browser, 'where-am-i')).toBe('resolved: "worker"')
    expect(await run(browser, 'add')).toBe('resolved: 3')
    expect(await run(browser, 'inline')).toBe(
      'resolved: {"thread":"worker","value":42}'
    )
  })

  describe('in a function', () => {
    it('should run a function with the directive in a web worker', async () => {
      const browser = await next.browser('/inline')

      expect(await run(browser, 'inline-where-am-i')).toBe('resolved: "worker"')
    })

    it('should pass the current values of the variables that the function closes over', async () => {
      const browser = await next.browser('/inline')

      expect(await run(browser, 'inline-closure')).toBe('resolved: 42')

      await browser.elementByCss('#set-rate').click()
      await retry(async () => {
        expect(await browser.elementByCss('#set-rate').text()).toBe('rate: 3')
      })
      expect(await run(browser, 'inline-closure')).toBe('resolved: 63')
    })

    it('should support arrow functions that use the rest of the module', async () => {
      const browser = await next.browser('/inline')

      // The function uses a variable of the component, a function and a
      // constant of the module, and another function with the directive.
      expect(await run(browser, 'inline-arrow')).toBe(
        'resolved: "total: 1005px in worker"'
      )
      expect(await run(browser, 'inline-arguments')).toBe(
        'resolved: "total: 1005em in worker"'
      )
    })

    it('should support functions that call themselves', async () => {
      const browser = await next.browser('/inline')

      expect(await run(browser, 'inline-function-expression')).toBe(
        'resolved: 120'
      )
      expect(await run(browser, 'inline-recursive')).toBe('resolved: [3,2,1,0]')
    })

    it('should reject with the error that the function throws', async () => {
      const browser = await next.browser('/inline')

      expect(await run(browser, 'inline-throw')).toBe(
        'rejected: TypeError: total: nope'
      )
    })

    it('should use one worker for all functions of a module', async () => {
      let page!: Page
      const browser = await next.browser('/inline', {
        beforePageLoad(p) {
          page = p
        },
      })
      expect(page.workers()).toHaveLength(0)

      await run(browser, 'inline-closure')
      await run(browser, 'inline-arrow')
      await run(browser, 'inline-recursive')
      expect(page.workers()).toHaveLength(1)
    })

    it('should only load what each thread uses', async () => {
      const browser = await next.browser('/inline')

      // The module that only the function with the directive uses is not
      // loaded in the window. The worker does not load the modules that only
      // the component uses.
      expect(await run(browser, 'inline-modules')).toBe(
        'resolved: ' +
          JSON.stringify({
            worker: { workerOnly: true, mainOnly: false },
            window: { workerOnly: false, mainOnly: true },
          })
      )
    })
  })

  if (isNextDev) {
    it('should replace the worker after editing a function with the directive', async () => {
      let page!: Page
      const browser = await next.browser('/inline', {
        beforePageLoad(p) {
          page = p
        },
      })
      await browser.elementByCss('#set-rate').click()
      expect(await run(browser, 'inline-closure')).toBe('resolved: 63')
      expect(page.workers()).toHaveLength(1)

      await next.patchFile(
        'app/inline/page.tsx',
        (content) =>
          content!.replace(
            'return amount * rate',
            'return amount * rate + 100'
          ),
        async () => {
          // The component keeps its state: only the function was replaced.
          await retry(async () => {
            expect(await run(browser, 'inline-closure')).toBe('resolved: 163')
          })
          // The worker that ran the previous version of the function is gone.
          await retry(async () => {
            expect(page.workers()).toHaveLength(1)
          })
        }
      )
    })

    it('should replace the worker after editing a "use worker" module', async () => {
      let page!: Page
      const browser = await next.browser('/', {
        beforePageLoad(p) {
          page = p
        },
      })
      expect(await run(browser, 'add')).toBe('resolved: 3')
      expect(page.workers()).toHaveLength(1)

      await next.patchFile(
        'app/workers/math.ts',
        (content) => content!.replace('return a + b', 'return a + b + 100'),
        async () => {
          await retry(async () => {
            expect(await run(browser, 'add')).toBe('resolved: 103')
          })
          // The worker that ran the previous version of the module is gone.
          await retry(async () => {
            expect(page.workers()).toHaveLength(1)
          })
        }
      )
    })
  }
})
