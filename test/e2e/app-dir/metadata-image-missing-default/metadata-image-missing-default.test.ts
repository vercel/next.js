import { nextTestSetup } from 'e2e-utils'

describe('metadata image missing a default export', () => {
  const { next, isNextDev } = nextTestSetup({
    files: __dirname,
    skipStart: true,
    skipDeployment: true,
  })

  it('explains why a shared component is treated as a route', async () => {
    if (isNextDev) {
      await next.start()
      expect((await next.fetch('/components/icon')).status).toBe(500)
    } else {
      const { exitCode } = await next.build()
      expect(exitCode).not.toBe(0)
    }

    expect(next.cliOutput).toContain(
      'Error: "app/components/icon.tsx" is a metadata image route because of its filename. Export a default function that returns an image. If this is a component, rename the file or move it into a private folder such as "app/_components".'
    )
  })
})
