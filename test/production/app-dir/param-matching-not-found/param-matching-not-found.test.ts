import { FileRef, nextTestSetup } from 'e2e-utils'
import { join } from 'node:path'

describe('coherent not-found parameter configurations', () => {
  const { next } = nextTestSetup({
    files: {
      app: new FileRef(join(__dirname, 'fixtures/valid')),
      'app/layout.tsx': new FileRef(join(__dirname, 'app/layout.tsx')),
      'next.config.ts': new FileRef(join(__dirname, 'next.config.ts')),
    },
    skipStart: true,
  })

  it('accepts inheritance, explicit agreement, and unrelated parameter definitions', async () => {
    const { exitCode, cliOutput } = await next.build()
    expect(cliOutput).not.toContain('must explicitly configure "not-found"')
    expect(exitCode).toBe(0)

    // Check that accepting the policies still produces each route's outputs.
    // If the manifest changes, preserve that scenario rather than exposing
    // internals solely to keep these assertions working.
    const manifest = await next.readJSON('.next/prerender-manifest.json')
    // Agreement on matching policy does not require identical allowed values.
    expect(manifest.routes['/en/a']).toBeDefined()
    expect(manifest.routes['/fr/b']).toBeDefined()
    // These slug parameters have distinct definitions despite the same name.
    expect(manifest.routes['/products/allowed']).toBeDefined()
    expect(manifest.routes['/blog/allowed']).toBeDefined()
    expect(manifest.routes['/explicit/en/a']).toBeDefined()
    expect(manifest.routes['/explicit/en/b']).toBeDefined()
    expect(manifest.routes['/slots/en']).toBeDefined()
    expect(manifest.routes['/open/one/a']).toBeDefined()
    expect(manifest.routes['/open/one/b']).toBeDefined()
  })
})
