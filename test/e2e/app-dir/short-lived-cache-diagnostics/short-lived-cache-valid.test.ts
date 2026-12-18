import { FileRef, isNextDev, nextTestSetup } from 'e2e-utils'
import { join } from 'path'

const routes = {
  'static-valid': 'Valid',
  'static-unused': 'Valid',
  'suspended-expire': 'Short expire',
}

describe('valid short-lived cache routes', () => {
  // This deployment needs only the valid routes. The diagnostic fixture also
  // contains routes that intentionally fail the build.
  const files = [
    'next.config.ts',
    'app/cache.tsx',
    'app/layout.tsx',
    ...Object.keys(routes).map((route) => `app/${route}/page.tsx`),
  ]
  const { next } = nextTestSetup({
    files: Object.fromEntries(
      files.map((file) => [file, new FileRef(join(__dirname, file))])
    ),
  })

  for (const [route, content] of Object.entries(routes)) {
    it(`allows /${route}`, async () => {
      const start = next.cliOutput.length
      const response = await next.fetch(`/${route}`)
      expect(response.status).toBe(200)
      expect(await response.text()).toContain(`<p>${content}</p>`)

      if (isNextDev) {
        expect(next.cliOutput.slice(start)).not.toContain('Next.js encountered')
      }
    })
  }
})
