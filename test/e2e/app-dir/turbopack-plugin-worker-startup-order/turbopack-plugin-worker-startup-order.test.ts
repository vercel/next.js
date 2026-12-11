import path from 'path'
import { nextTestSetup } from 'e2e-utils'

// The preload controls worker startup in the local build process.
// @force-gate !deploy
// @force-gate turbopack
// @force-gate !dev
describe('Turbopack plugin worker startup order', () => {
  const { next } = nextTestSetup({
    files: path.join(__dirname, 'fixture'),
    skipStart: true,
  })

  it('keeps PostCSS and webpack loader workers in their own pools', async () => {
    const result = await next.build({
      env: {
        NODE_OPTIONS: `--require "${path.join(next.testDir, 'reorder-worker-startup.cjs')}"`,
      },
    })
    expect(result.exitCode).toBe(0)
    await next.start({ skipBuild: true })

    const loaderPage = await next.render('/')
    expect(loaderPage).toContain('Loaded by the webpack loader')

    const browser = await next.browser('/css')
    expect(
      await browser.eval(() =>
        getComputedStyle(document.querySelector('p')!)
          .getPropertyValue('--postcss-ran')
          .trim()
      )
    ).toBe('yes')
  })
})
