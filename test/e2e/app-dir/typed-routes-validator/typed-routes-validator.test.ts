import execa from 'execa'
import { nextTestSetup } from 'e2e-utils'
import { getDistDir, retry } from 'next-test-utils'

// TODO(deploy-test-completion): Re-enable this suite in deploy mode.
// It likely expects a local build failure instead of a successful deployment.
// @force-gate !deploy
describe('typed-routes-validator', () => {
  const { next, isNextDev } = nextTestSetup({
    files: __dirname,
    skipStart: true,
  })

  it('should generate route validation correctly', async () => {
    if (isNextDev) {
      await next.start()
      await next.fetch('/')
    } else {
      await next.build()
    }

    try {
      const dts = await next.readFile(`${getDistDir()}/types/validator.ts`)
      // sanity check that dev generation is working
      expect(dts).toContain('const handler = {} as typeof import(')
    } finally {
      if (isNextDev) {
        await next.stop()
      }
    }
  })

  it('should have passing tsc after the server generated types', async () => {
    if (isNextDev) {
      await next.start()
    } else {
      await next.build()
    }
    try {
      if (isNextDev) {
        // In dev mode, route types are generated asynchronously after the server starts.
        // Might take a few tries before all the relevant types exist.
        await retry(async () => {
          const { stdout, stderr } = await execa('pnpm', ['tsc', '--noEmit'], {
            cwd: next.testDir,
            reject: false,
          })

          expect({ stdout, stderr }).toEqual({
            stdout: '',
            stderr: '',
          })
        })
      } else {
        const { stdout, stderr } = await execa('pnpm', ['tsc', '--noEmit'], {
          cwd: next.testDir,
          reject: false,
        })

        expect({ stdout, stderr }).toEqual({
          stdout: '',
          stderr: '',
        })
      }
    } finally {
      if (isNextDev) {
        await next.stop()
      }
    }
  })

  // Authored files must update type generation before any request compiles them.
  // @force-gate dev
  describe('development discovery updates', () => {
    // Route observation and type generation can require several polling cycles.
    const discoveryTimeout = 15_000

    beforeEach(async () => {
      await next.start()
    })

    afterEach(async () => {
      await next.stop()
      await next.deleteFile('app/inventory-layout-only')
      await next.deleteFile('app/inventory-renamed')
      await next.deleteFile('app/inventory-metadata')
    })

    it('should add, rename, and remove a layout without an executable page', async () => {
      await next.patchFile(
        'app/inventory-layout-only/layout.tsx',
        'export default function Layout({ children }: { children: React.ReactNode }) { return children }'
      )
      await retry(async () => {
        const validator = await next.readFile(
          `${getDistDir()}/types/validator.ts`
        )
        expect(validator).toContain('app/inventory-layout-only/layout.tsx')
        const routes = await next.readFile(`${getDistDir()}/types/routes.d.ts`)
        expect(routes).toContain('"/inventory-layout-only"')
      }, discoveryTimeout)
      expect((await next.fetch('/inventory-layout-only')).status).toBe(404)

      await next.renameFile(
        'app/inventory-layout-only/layout.tsx',
        'app/inventory-layout-only/layout.ts'
      )
      await retry(async () => {
        const validator = await next.readFile(
          `${getDistDir()}/types/validator.ts`
        )
        expect(validator).toContain('app/inventory-layout-only/layout.ts')
        expect(validator).not.toContain('app/inventory-layout-only/layout.tsx')
      }, discoveryTimeout)

      await next.deleteFile('app/inventory-layout-only/layout.ts')
      await retry(async () => {
        const validator = await next.readFile(
          `${getDistDir()}/types/validator.ts`
        )
        expect(validator).not.toContain('app/inventory-layout-only/layout')
        const routes = await next.readFile(`${getDistDir()}/types/routes.d.ts`)
        expect(routes).not.toContain('"/inventory-layout-only"')
      }, discoveryTimeout)
    })

    it('should update metadata route types when generator exports change', async () => {
      await next.patchFile(
        'app/inventory-metadata/sitemap.ts',
        'export default function sitemap() { return [] }'
      )
      await retry(async () => {
        const routes = await next.readFile(`${getDistDir()}/types/routes.d.ts`)
        expect(routes).toContain('"/inventory-metadata/sitemap.xml"')
      }, discoveryTimeout)
      await next.patchFile(
        'app/inventory-metadata/sitemap.ts',
        `export function generateSitemaps() { return [{ id: 0 }] }
         export default function sitemap() { return [] }`
      )
      await retry(async () => {
        const routes = await next.readFile(`${getDistDir()}/types/routes.d.ts`)
        expect(routes).toContain(
          '"/inventory-metadata/sitemap/[__metadata_id__]"'
        )
        expect(routes).not.toContain('"/inventory-metadata/sitemap.xml"')
      }, discoveryTimeout)
    })

    it('should update validators when a route keeps its URL but changes source extension', async () => {
      await next.patchFile(
        'app/inventory-renamed/page.tsx',
        'export default function Page() { return "same route" }'
      )
      await retry(async () => {
        const routes = await next.readFile(`${getDistDir()}/types/routes.d.ts`)
        expect(routes).toContain('"/inventory-renamed"')
      }, discoveryTimeout)
      await next.renameFile(
        'app/inventory-renamed/page.tsx',
        'app/inventory-renamed/page.ts'
      )
      await retry(async () => {
        const validator = await next.readFile(
          `${getDistDir()}/types/validator.ts`
        )
        expect(validator).toContain('app/inventory-renamed/page.ts\n')
        expect(validator).not.toContain('app/inventory-renamed/page.tsx')
      }, discoveryTimeout)
      expect(await next.render('/inventory-renamed')).toContain('same route')
    })
  })
})
