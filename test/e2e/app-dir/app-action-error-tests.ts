import type { setupAppActionTest } from './app-action-test-setup'
import { retry } from 'next-test-utils'

export const GENERIC_RSC_ERROR =
  'Error: Minified React error #441; visit https://react.dev/errors/441 for the full message or use the non-minified dev environment for full errors and additional helpful warnings.'

type AppActionTest = ReturnType<typeof setupAppActionTest>

export function registerInvalidActionTests({
  next,
  isNextDev,
  isNextDeploy,
}: AppActionTest) {
  it('should report errors with bad inputs correctly', async () => {
    const browser = await next.browser('/error-handling', {
      pushErrorAsConsoleLog: true,
    })

    await browser.elementByCss('#submit').click()

    await retry(async () => {
      const logs = await browser.log()

      expect(logs).toMatchObject(
        expect.arrayContaining([
          expect.objectContaining({
            message: expect.stringContaining(
              isNextDev
                ? 'Cannot access value on the server.'
                : GENERIC_RSC_ERROR.replace(/^Error: /, '')
            ),
          }),
        ])
      )
    })
  })

  it('should propagate errors from a `text/plain` response to an error boundary', async () => {
    const customErrorText = 'Custom error!'
    const browser = await next.browser('/error-handling', {
      beforePageLoad(page) {
        page.route('**/error-handling', async (route) => {
          const requestHeaders = await route.request().allHeaders()
          if (requestHeaders['next-action']) {
            await route.fulfill({
              status: 500,
              contentType: 'text/plain',
              body: customErrorText,
            })
          } else {
            await route.continue()
          }
        })
      },
    })

    await browser.elementById('submit-transition').click()
    const error = await browser.waitForElementByCss('#error-text')
    expect(await error.text()).toBe(customErrorText)
  })

  it('should trigger an error boundary for action responses with an invalid content-type', async () => {
    const customErrorText = 'Custom error!'
    const browser = await next.browser('/error-handling', {
      beforePageLoad(page) {
        page.route('**/error-handling', async (route) => {
          const requestHeaders = await route.request().allHeaders()
          if (requestHeaders['next-action']) {
            await route.fulfill({
              status: 500,
              contentType: 'application/json',
              body: JSON.stringify({ error: customErrorText }),
            })
          } else {
            await route.continue()
          }
        })
      },
    })

    await browser.elementById('submit-transition').click()
    const error = await browser.waitForElementByCss('#error-text')
    expect(await error.text()).toBe(
      'An unexpected response was received from the server.'
    )
  })

  it('should error if server action arguments list is too long', async () => {
    const browser = await next.browser('/too-many-args')
    const cliOutputIndex = next.cliOutput.length
    await browser.elementById('submit').click()
    const expectedError =
      'Error: Server Action arguments list is too long (1001). Maximum allowed is 1000.'

    const error = await browser.waitForElementByCss('#error-text')
    if (isNextDev) {
      expect(await error.text()).toBe(expectedError)
    } else {
      expect(await error.text()).toBe(GENERIC_RSC_ERROR)
    }

    if (!isNextDeploy) {
      const cliOutput = next.cliOutput.slice(cliOutputIndex)
      expect(cliOutput).toInclude(expectedError)
      expect(cliOutput).not.toInclude('Action was called')
    }
  })
}

export function registerNonActionFormTest({
  next,
  isNextDeploy,
}: AppActionTest) {
  it('should not log errors for non-action form POSTs', async () => {
    const logs: string[] = []
    next.on('stdout', (log) => {
      logs.push(log)
    })
    next.on('stderr', (log) => {
      logs.push(log)
    })

    const browser = await next.browser('/non-action-form')
    await browser.elementByCss('button').click()

    await retry(async () => {
      expect(await browser.url()).toBe(`${next.url}/`)
    })

    // we don't have access to runtime logs on deploy
    if (!isNextDeploy) {
      await retry(() => {
        expect(
          logs.some((log) =>
            log.includes('Failed to find Server Action "null"')
          )
        ).toBe(false)
      })
    }
  })
}

export function registerActionErrorRecoveryTests({ next }: AppActionTest) {
  it('should be possible to catch network errors', async () => {
    const browser = await next.browser('/catching-error', {
      beforePageLoad(page) {
        page.route('**/catching-error', (route) => {
          if (route.request().method() !== 'POST') {
            route.fallback()
            return
          }

          route.abort('internetdisconnected')
        })
      },
    })

    await browser.elementById('good-action').click()

    // verify that the app didn't crash after the error was thrown
    expect(await browser.elementById('submitted-msg').text()).toBe('Submitted!')

    // Verify that the catch log was printed
    const logs = await browser.log()
    expect(
      logs.some((log) => log.message === 'error caught in user code')
    ).toBe(true)
  })

  it('should be possible to catch regular errors', async () => {
    const browser = await next.browser('/catching-error')

    await browser.elementById('bad-action').click()

    // verify that the app didn't crash after the error was thrown
    expect(await browser.elementById('submitted-msg').text()).toBe('Submitted!')

    // Verify that the catch log was printed
    const logs = await browser.log()
    expect(
      logs.some((log) => log.message === 'error caught in user code')
    ).toBe(true)
  })
}
