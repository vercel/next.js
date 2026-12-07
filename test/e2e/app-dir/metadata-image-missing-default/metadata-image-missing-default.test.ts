import path from 'node:path'
import { FileRef, nextTestSetup } from 'e2e-utils'

describe('metadata image missing a default export', () => {
  const { next, isNextDev, isRspack } = nextTestSetup({
    files: new FileRef(path.join(__dirname, 'fixtures', 'missing-default')),
    skipStart: true,
  })

  it('explains why a shared component is treated as a route', async () => {
    if (isNextDev) {
      await next.start()
      expect((await next.fetch('/components/icon')).status).toBe(500)
    } else {
      await expect(next.start()).rejects.toThrow()
      // Rspack does not expose the module's default export to the loader.
      if (!isRspack) {
        expect(next.cliOutput).not.toContain('Collecting page data')
      }
    }

    expect(next.cliOutput).toContain('app/components/icon.tsx')
    expect(next.cliOutput).toContain(
      'Export a default function that returns an image.'
    )
    expect(next.cliOutput).toContain('app/_components')
    expect(next.cliOutput).toContain(
      'https://nextjs.org/docs/app/api-reference/file-conventions/metadata/app-icons#using-icontsx-for-a-shared-component'
    )
  }, 240_000)
})

describe('metadata image with a valid default export', () => {
  const { next } = nextTestSetup({
    files: new FileRef(path.join(__dirname, 'fixtures', 'valid')),
  })

  it.each(['/re-export/icon', '/commonjs/icon'])(
    'serves an image from %s',
    async (route) => {
      const response = await next.fetch(route)
      expect(response.status).toBe(200)
      expect(response.headers.get('content-type')).toBe('image/svg+xml')
      expect(await response.text()).toContain('<svg')
    }
  )
})
