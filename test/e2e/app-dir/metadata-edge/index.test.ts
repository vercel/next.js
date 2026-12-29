import { nextTestSetup } from 'e2e-utils'
import imageSize from 'image-size'
import path from 'path'

describe('app dir - Metadata API on the Edge runtime', () => {
  const { next, isNextStart, isTurbopack } = nextTestSetup({
    files: __dirname,
  })

  describe('OG image route', () => {
    if (isNextStart) {
      it('should not bundle `ImageResponse` into the page worker', async () => {
        const middlewareManifest = JSON.parse(
          await next.readFile('.next/server/middleware-manifest.json')
        )

        // Confirm the marker string still exists in the actual Edge OG image route
        // so an empty list on the page workers proves `ImageResponse` was excluded.
        const uniqueOgRouteFiles = [
          ...new Set<string>(
            middlewareManifest.functions['/another/opengraph-image/route'].files
          ),
        ]
        const ogRouteFilesThatHaveImageResponse = uniqueOgRouteFiles.filter(
          (file) =>
            next
              .readFileSync(path.join('.next', file))
              .includes('loadAdditionalAsset')
        )
        expect(ogRouteFilesThatHaveImageResponse).not.toBeEmpty()

        const uniquePageFiles = [
          ...new Set<string>(middlewareManifest.functions['/page'].files),
        ]

        const pageFilesThatHaveImageResponse = uniquePageFiles.filter(
          (file) => {
            return next
              .readFileSync(path.join('.next', file))
              .includes('loadAdditionalAsset')
          }
        )

        const uniqueAnotherFiles = [
          ...new Set<string>(
            middlewareManifest.functions['/another/page'].files
          ),
        ]
        expect(uniqueAnotherFiles).not.toBeEmpty()

        const anotherFilesThatHaveImageResponse = uniqueAnotherFiles.filter(
          (file) => {
            return (
              next
                .readFileSync(path.join('.next', file))
                // It checks if the `@vercel/og` package is shared between the two routes.
                .includes('loadAdditionalAsset')
            )
          }
        )

        if (isTurbopack) {
          // With `'use turbopack: no side effects'` on `image-response` / `next/og`
          // and ESM client resolution, Turbopack omits `ImageResponse` from the page
          // workers altogether.
          expect(pageFilesThatHaveImageResponse).toBeEmpty()
          expect(anotherFilesThatHaveImageResponse).toBeEmpty()
        } else {
          expect(pageFilesThatHaveImageResponse).not.toBeEmpty()
          // Grab the list of files that hold `ImageResponse`. Given the chunking should create the same file for both routes it should end up being the same object.
          // This test was added to ensure that we don't include `ImageResponse` in the individual page bundles: https://github.com/vercel/next.js/pull/51950.
          expect(pageFilesThatHaveImageResponse).toMatchObject(
            anotherFilesThatHaveImageResponse
          )
        }
      })
    }
  })

  it('should render OpenGraph image meta tag correctly', async () => {
    const html$ = await next.render$('/')
    const ogUrl = new URL(html$('meta[property="og:image"]').attr('content'))
    const imageBuffer = Buffer.from(
      await (await next.fetch(ogUrl.pathname)).arrayBuffer()
    )

    const size = imageSize(imageBuffer)
    expect([size.width, size.height]).toEqual([1200, 630])
  })
})
