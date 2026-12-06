import { nextTestSetup } from 'e2e-utils'

describe('metadata image missing a default export', () => {
  const { next, isNextDev, isRspack } = nextTestSetup({
    files: __dirname,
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

  it('serves an image handler re-exported as the default', async () => {
    await next.stop()
    await next.clean()
    await next.patchFile(
      'app/components/render-icon.ts',
      `export function renderIcon() {
        return new Response('<svg xmlns="http://www.w3.org/2000/svg"/>', {
          headers: { 'content-type': 'image/svg+xml' },
        })
      }`
    )
    await next.patchFile(
      'app/components/icon.tsx',
      (source) =>
        source + "\nexport { renderIcon as default } from './render-icon'\n"
    )

    await next.start()
    const response = await next.fetch('/components/icon')
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('image/svg+xml')
  }, 240_000)
})
