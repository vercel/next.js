import path from 'path'
import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

// Deploy cannot host these fixtures: a distDir inside the static root makes
// Vercel's static-output copy recurse and the deployment itself fails.
// @force-gate !deploy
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
  const { next } = nextTestSetup({
    files: path.join(__dirname, fixture),
    skipStart: true,
  })

  it('refuses to run with a distDir overlapping a served static root', async () => {
    // `next build` rejects right away, while `next dev` binds a port and
    // reports itself ready before it loads the config, then exits.
    await next.start().catch(() => {})

    await retry(async () => {
      expect(next.cliOutput).toContain(
        `The '${reservedDir}' directory is reserved in Next.js and can not be set as the 'distDir' or contain it.`
      )
    })
  })
})
