import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

describe('app-dir - no server actions', () => {
  const missingActionId = '0'.repeat(42)

  const { next, isNextDeploy } = nextTestSetup({
    files: __dirname,
  })

  it.each([
    {
      description: 'a malformed id',
      actionId: 'abc123',
      expectedStatus: 400,
      expectedError:
        'The Server Reference ID did not match the expected format. Received "abc123".\nRead more: https://nextjs.org/docs/messages/failed-to-find-server-action',
    },
    {
      description: 'a plausible but missing id',
      actionId: missingActionId,
      expectedStatus: 409,
      expectedError: `Failed to find Server Action "${missingActionId}". This request might be from an older or newer deployment.\nRead more: https://nextjs.org/docs/messages/failed-to-find-server-action`,
    },
  ])(
    'should error when triggering a fetch action with $description on an app with no server actions',
    async ({ actionId, expectedStatus, expectedError }) => {
      const res = await next.fetch('/', {
        method: 'POST',
        headers: {
          'Next-Action': actionId,
        },
      })

      expect(res.status).toBe(expectedStatus)
      expect(res.headers.get('x-nextjs-action-not-found')).toBe('1')

      // Runtime logs and custom headers are not forwarded to the client when deployed.
      if (!isNextDeploy) {
        await retry(async () => expect(next.cliOutput).toContain(expectedError))
      }
    }
  )

  it('should error when triggering an MPA action on an app with no server actions', async () => {
    const formData = new FormData()
    formData.append('test', 'value')

    const res = await next.fetch('/', {
      method: 'POST',
      headers: {
        'Content-Type': 'multipart/form-data; boundary=test',
      },
      body: formData,
    })

    expect(res.status).toBe(409)
    expect(res.headers.get('x-nextjs-action-not-found')).toBe('1')

    // Runtime logs are not available when deployed.
    if (!isNextDeploy) {
      await retry(async () => {
        expect(next.cliOutput).toContain(
          'Failed to find Server Action. This request might be from an older or newer deployment.\nRead more: https://nextjs.org/docs/messages/failed-to-find-server-action'
        )
      })
    }
  })
})
