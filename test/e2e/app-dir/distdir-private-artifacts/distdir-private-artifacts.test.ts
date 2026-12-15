import path from 'path'
import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

describe.each([
  {
    fixture: 'public-overlap',
    reservedDir: 'public',
  },
  {
    fixture: 'public-alias',
    reservedDir: 'public',
  },
  {
    fixture: 'public-nested',
    reservedDir: 'public',
  },
  {
    fixture: 'static-root',
    reservedDir: 'static',
  },
])('distdir-private-artifacts $fixture', ({ fixture, reservedDir }) => {
  const { next, skipped } = nextTestSetup({
    files: path.join(__dirname, fixture),
    skipStart: true,
    // Deploy cannot host these fixtures: a distDir inside the static root makes
    // Vercel's static-output copy recurse and the deployment itself fails.
    skipDeployment: true,
  })

  if (skipped) {
    return
  }

  it('refuses to run with a distDir overlapping a served static root', async () => {
    // `next build` rejects right away, and `next dev` loads the config and
    // exits before it reports itself ready.
    await next.start().catch(() => {})

    await retry(async () => {
      expect(next.cliOutput).toContain(
        `The '${reservedDir}' directory is reserved in Next.js and can not be set as the 'distDir' or contain it.`
      )
    })
  })
})
