import path from 'path'
import { nextTestSetup } from 'e2e-utils'

// Turbopack runs PostCSS in Node.js side processes. They talk to the Rust
// process over a channel they inherit as their stdin rather than over a local
// TCP connection, so that this works in sandboxes that block local networking.
// The preload denies connections to local ports in every Node.js process of the
// build. It runs in a local child process, not a deployment.
// @force-gate !deploy
// @force-gate turbopack
describe('turbopack css node process without loopback', () => {
  const { next, isNextDev } = nextTestSetup({
    files: path.join(__dirname, 'fixture'),
    skipStart: true,
  })

  it('runs PostCSS when the side process cannot connect to a local port', async () => {
    const env = {
      NODE_OPTIONS: `--require "${path.join(
        next.testDir,
        'deny-local-port-connect.js'
      )}"`,
    }

    if (isNextDev) {
      await next.start({ env })
    } else {
      const result = await next.build({ env })
      expect(result.exitCode).toBe(0)
      // Serving the build doesn't run PostCSS, so it doesn't need the preload.
      await next.start({ skipBuild: true })
    }

    const browser = await next.browser('/')
    expect(
      await browser.eval(() =>
        getComputedStyle(document.querySelector('.hello'))
          .getPropertyValue('--postcss-ran')
          .trim()
      )
    ).toBe('yes')
    expect(next.cliOutput).not.toContain('ENETUNREACH')
  })
})
