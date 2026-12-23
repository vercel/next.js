import { nextTestSetup } from 'e2e-utils'
import fs from 'fs/promises'
import path from 'path'

// Webpack itself isn't deterministic
;(process.env.IS_TURBOPACK_TEST ? describe : describe.skip)(
  'deterministic build - fallback params',
  () => {
    const { next } = nextTestSetup({
      files: {
        'app/layout.js': `
          export default function Layout({ children }) {
            return <html><body>{children}</body></html>
          }
        `,
        // No generateStaticParams, so the build prerenders a fallback shell.
        'app/items/[slug]/page.js': `
          import { Suspense } from 'react'

          async function Item({ params }) {
            const { slug } = await params
            return <p>{slug}</p>
          }

          export default function Page({ params }) {
            return (
              <Suspense fallback={<p>loading</p>}>
                <Item params={params} />
              </Suspense>
            )
          }
        `,
      },
      nextConfig: {
        cacheComponents: true,
        generateBuildId: () => 'build-id',
      },
      skipStart: true,
      disableAutoSkewProtection: true,
    })

    async function buildAndReadSegments() {
      expect((await next.build()).exitCode).toBe(0)

      const dir = 'server/app/items/[slug].segments'
      const files = await fs.readdir(
        path.join(next.testDir, next.distDir, dir),
        { recursive: true }
      )
      return Object.fromEntries(
        await Promise.all(
          files
            .filter((file) => file.endsWith('.rsc'))
            .sort()
            .map(async (file) => [
              file,
              await next.readFile(path.join(next.distDir, dir, file)),
            ])
        )
      )
    }

    it('should prerender identical segments for a fallback shell', async () => {
      const first = await buildAndReadSegments()
      const second = await buildAndReadSegments()

      expect(Object.keys(first)).toContain('_full.segment.rsc')
      expect(second).toEqual(first)
    })
  }
)
