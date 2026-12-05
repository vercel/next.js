import { isNextStart, nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'
import fs from 'fs/promises'
import path from 'path'
import { promisify } from 'util'
import globOrig from 'glob'

const glob = promisify(globOrig)

// The configured module type rules are specific to Turbopack.
// @force-gate turbopack
describe('configured-module-server-action', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  it.each([
    ['typescript', '#run-ts', 'TS_SERVER_ONLY_SECRET:2'],
    ['ecmascript', '#run-js', 'JS_SERVER_ONLY_SECRET:2'],
  ])(
    'calls a Server Action from a configured %s module on the server',
    async (_type, button, expected) => {
      const browser = await next.browser('/')
      await browser.elementByCss(button).click()
      await retry(async () => {
        expect(await browser.elementByCss('#result').text()).toBe(expected)
      })
    }
  )

  it('treats a configured module with "use client" as a client reference', async () => {
    const browser = await next.browser('/')
    expect(await browser.elementByCss('#counter').text()).toBe('count:0')
    await browser.elementByCss('#counter').click()
    await retry(async () => {
      expect(await browser.elementByCss('#counter').text()).toBe('count:1')
    })
  })

  // Client chunks on disk are only complete after a production build.
  if (isNextStart) {
    it('does not include Server Action bodies in client chunks', async () => {
      const staticDir = path.join(next.testDir, '.next/static')
      const chunkPaths = await glob('**/*.js', { cwd: staticDir, nodir: true })
      const chunks = await Promise.all(
        chunkPaths.map((chunkPath) =>
          fs.readFile(path.join(staticDir, chunkPath), 'utf8')
        )
      )
      expect(chunks).not.toHaveLength(0)
      for (const chunk of chunks) {
        expect(chunk).not.toContain('TS_SERVER_ONLY_SECRET')
        expect(chunk).not.toContain('JS_SERVER_ONLY_SECRET')
      }
    })
  }
})
