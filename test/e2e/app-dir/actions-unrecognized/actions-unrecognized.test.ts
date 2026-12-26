import { nextTestSetup } from 'e2e-utils'
import { createRequestTracker } from 'e2e-utils/request-tracker'
import { retry } from 'next-test-utils'
import { outdent } from 'outdent'

describe('unrecognized server actions', () => {
  const unrecognizedActionId = '0'.repeat(42)

  const { next, isNextDeploy } = nextTestSetup({
    files: __dirname,
  })

  let cliOutputPosition: number = 0
  beforeEach(() => {
    cliOutputPosition = next.cliOutput.length
  })
  const getLogs = () => {
    return next.cliOutput.slice(cliOutputPosition)
  }

  // This is disabled when deployed because the 404 page will be served as a static route
  // which will not support POST requests, and will return a 405 instead.
  if (!isNextDeploy) {
    it('should 404 when POSTing a non-server-action request to a nonexistent page', async () => {
      const res = await next.fetch('/non-existent-route', {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: 'foo=bar',
      })

      const cliOutput = getLogs()
      expect(cliOutput).not.toContain('TypeError')
      expect(cliOutput).not.toContain(
        'Missing `origin` header from a forwarded Server Actions request'
      )
      expect(res.status).toBe(404)
    })

    describe.each([
      {
        idType: 'malformed',
        actionId: '123',
        expectedStatus: 400,
        expectedError: outdent`
          The Server Reference ID did not match the expected format. Received "123".
          Read more: https://nextjs.org/docs/messages/failed-to-find-server-action
        `,
      },
      {
        idType: 'plausible but missing',
        actionId: unrecognizedActionId,
        expectedStatus: 409,
        expectedError: outdent`
          Failed to find Server Action "${unrecognizedActionId}". This request might be from an older or newer deployment.
          Read more: https://nextjs.org/docs/messages/failed-to-find-server-action
        `,
      },
      {
        // A well-known property name is excluded from server reference
        // validation in the module map (so framework reflection probes don't
        // throw), which means the lookup returns undefined rather than throwing.
        // We should still surface a diagnosable error instead of a TypeError.
        idType: 'well-known property name',
        actionId: 'toString',
        expectedStatus: 400,
        expectedError: outdent`
          The Server Reference ID did not match the expected format. Received "toString".
          Read more: https://nextjs.org/docs/messages/failed-to-find-server-action
        `,
      },
    ])('with a $idType id', ({ actionId, expectedStatus, expectedError }) => {
      it.each([
        {
          // encodeReply encodes simple args as plaintext.
          name: 'plaintext',
          request: {
            contentType: 'text/plain;charset=UTF-8',
            body: '{}',
          },
        },
        {
          // encodeReply encodes complex args as FormData.
          // this body is empty and wouldn't match how react encodes an action, but it should be rejected
          // before we even get to parsing the FormData, so it doesn't really matter.
          name: 'form-data/multipart',
          request: {
            body: new FormData(),
          },
        },
      ])(
        'should reject a server action POST to a nonexistent page: $name',
        async ({ request: { contentType, body } }) => {
          const res = await next.fetch('/non-existent-route', {
            method: 'POST',
            headers: {
              'next-action': actionId,
              ...(contentType ? { 'content-type': contentType } : undefined),
            },
            body,
          })

          expect(res.status).toBe(expectedStatus)

          // The response can reach the test before the server's stderr does.
          await retry(async () => expect(getLogs()).toInclude(expectedError))
          const cliOutput = getLogs()
          expect(cliOutput).not.toContain('TypeError')
          expect(cliOutput).not.toContain(
            'Missing `origin` header from a forwarded Server Actions request'
          )
        }
      )
    })
  }

  it('should error when POSTing a urlencoded action to a nonexistent page', async () => {
    const res = await next.fetch('/non-existent-route', {
      method: 'POST',
      headers: {
        'next-action': '123',
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: 'foo=bar',
    })

    // On deploy, this would hit the 404 route which is a static page, and returns a 405 instead.
    expect(res.status).toBeOneOf([405, 404])
  })

  describe.each(['nodejs', 'edge'])(
    'should error and log a warning when submitting a server action with an unrecognized ID - %s',
    (runtime) => {
      it.each([
        {
          description: 'a malformed ID',
          actionId: '123',
          expectedStatus: 400,
          expectedBody: 'Invalid Server Action request.',
          expectedError: 'Invalid Server Actions request.',
        },
        {
          description: 'a plausible but missing ID',
          actionId: unrecognizedActionId,
          expectedStatus: 409,
          expectedBody: 'Server Action unavailable.',
          expectedError: outdent`
              Failed to find Server Action "${unrecognizedActionId}". This request might be from an older or newer deployment.
              Read more: https://nextjs.org/docs/messages/failed-to-find-server-action
            `,
        },
      ])(
        'should reject an MPA action with $description',
        async ({ actionId, expectedStatus, expectedBody, expectedError }) => {
          const boundary = '----nextjs-test-boundary'
          const body = `--${boundary}\r\nContent-Disposition: form-data; name="$ACTION_ID_${actionId}"\r\n\r\n\r\n--${boundary}--\r\n`

          const response = await next.fetch(`/${runtime}/unrecognized-action`, {
            method: 'POST',
            headers: {
              'content-type': `multipart/form-data; boundary=${boundary}`,
            },
            body,
          })

          expect(response.status).toBe(expectedStatus)
          expect(response.headers.get('content-type')).toStartWith('text/plain')
          expect(await response.text()).toBe(expectedBody)

          if (!isNextDeploy) {
            await retry(async () => expect(getLogs()).toInclude(expectedError))
          }
        }
      )

      it.each([
        {
          description: 'without a boundary',
          contentType: 'multipart/form-data',
          body: 'junk',
        },
        {
          description: 'without boundary delimiters',
          contentType: 'multipart/form-data; boundary=x',
          body: 'junk',
        },
        {
          description: 'with a part without a name',
          contentType: 'multipart/form-data; boundary=x',
          body: '--x\r\nContent-Disposition: form-data\r\n\r\nv\r\n--x--\r\n',
        },
      ])(
        'should reject a malformed multipart body $description with 400',
        async ({ contentType, body }) => {
          const response = await next.fetch(`/${runtime}/unrecognized-action`, {
            method: 'POST',
            headers: { 'content-type': contentType },
            body,
          })

          expect(response.status).toBe(400)
        }
      )

      it.each([
        { description: 'a form submission', headers: {}, body: new FormData() },
        {
          description: 'a fetch action',
          headers: {
            'next-action': unrecognizedActionId,
            'content-type': 'text/plain;charset=UTF-8',
          },
          body: '{}',
        },
      ])(
        'should reject $description from a foreign origin with 403',
        async ({ headers, body }) => {
          const response = await next.fetch(`/${runtime}/unrecognized-action`, {
            method: 'POST',
            headers: { origin: 'https://example.invalid', ...headers },
            body,
          })

          expect(response.status).toBe(403)

          if (!isNextDeploy) {
            await retry(async () =>
              expect(getLogs()).toInclude('does not match `origin` header')
            )
          }
        }
      )

      const testUnrecognizedActionSubmission = async ({
        formId,
        disableJavaScript,
      }: {
        formId: string
        disableJavaScript: boolean
      }) => {
        const browser = await next.browser(`/${runtime}/unrecognized-action`, {
          disableJavaScript,
        })
        const requestTracker = createRequestTracker(browser)

        const [_, response] = await requestTracker.captureResponse(
          async () =>
            await browser
              .elementByCss(`form#${formId} button[type="submit"]`)
              .click(),
          {
            request: {
              method: 'POST',
              pathname: `/${runtime}/unrecognized-action`,
            },
          }
        )

        if (!disableJavaScript) {
          // A fetch action, sent via the router.
          expect(response.status()).toBe(409)
          // NOTE: we cannot validate the response text, because playwright hangs on `response.text()` for some reason.
          expect(response.headers()['content-type']).toStartWith('text/plain')

          // The submission should throw and trigger our error boundary.
          expect(await browser.elementByCss(`#error-boundary`).text()).toMatch(
            /Error boundary: Server Action ".+?" was not found on the server\./
          )

          // We responded with a 409, but we shouldn't trigger a not-found (either a custom or a default one)
          expect(await browser.elementByCss('body').text()).not.toContain(
            'Not found'
          )
          expect(await browser.elementByCss('body').text()).not.toContain(
            'my-not-found'
          )

          if (!isNextDeploy) {
            await retry(async () =>
              expect(getLogs()).toInclude(outdent`
              Failed to find Server Action "${unrecognizedActionId}". This request might be from an older or newer deployment.
              Read more: https://nextjs.org/docs/messages/failed-to-find-server-action
            `)
            )
          }
        } else {
          // An MPA action, sent without JS.
          expect(response.status()).toBe(409)
          expect(response.headers()['content-type']).toStartWith('text/plain')
          expect(await browser.elementByCss('body').text()).toBe(
            'Server Action unavailable.'
          )

          if (!isNextDeploy) {
            await retry(async () =>
              expect(getLogs()).toInclude(
                `Error: Failed to find Server Action "${unrecognizedActionId}". This request might be from an older or newer deployment`
              )
            )
          }
        }
      }

      it.each([
        {
          description: 'js enabled',
          disableJavaScript: false,
        },
        {
          description: 'js disabled',
          disableJavaScript: true,
        },
      ])(
        'server action invoked via form - $description',
        async ({ disableJavaScript }) => {
          await testUnrecognizedActionSubmission({
            formId: 'form-direct',
            disableJavaScript,
          })
        }
      )

      // these forms rely on client-side JS, so we can't test them with JS disabled
      it.each([
        {
          description: 'with simple argument',
          formId: 'form-simple-argument',
        },
        {
          description: 'with complex argument',
          formId: 'form-complex-argument',
        },
      ])('server action invoked from JS - $description', async ({ formId }) => {
        await testUnrecognizedActionSubmission({
          formId,
          disableJavaScript: false,
        })
      })
    }
  )
})
