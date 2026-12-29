import type { ReactElement } from 'react'
import type { GetRasterizer } from 'next/dist/compiled/@vercel/og/types'
import type { LegacyCompatibilityOptions } from 'next/dist/compiled/@vercel/og/satori'
import {
  DEFAULT_IMAGE_RESPONSE_LEGACY_COMPATIBILITY,
  type ImageResponseLegacyCompatibilityConfig,
} from './legacy-compatibility'

type OgModule = typeof import('next/dist/compiled/@vercel/og')
type OgImageResponseArgs = ConstructorParameters<OgModule['ImageResponse']>

export type ImageResponseOptions = Omit<
  NonNullable<OgImageResponseArgs[1]>,
  'legacyCompatibility'
> & {
  /**
   * The renderer used to convert the generated SVG to a PNG. Ignored when
   * `rasterizer` is provided.
   *
   * Defaults to `'resvg'`. Do not use `'sharp'` when image sources are
   * user-controlled. `'sharp'` is only available in the Node.js runtime;
   * the Edge runtime always uses `'resvg'`. If `'sharp'` is selected but
   * `sharp` is not installed, `'resvg'` is used instead.
   *
   * @default 'resvg'
   */
  renderer?: 'resvg' | 'sharp'
  /**
   * Experimental options for `ImageResponse`. These options may change or be
   * removed in future versions.
   */
  experimental?: {
    /**
     * Per-image override for Satori's `legacyCompatibility` layout options.
     * Pass an object to override individual options, or `false` to opt into
     * all of Satori's browser-like layout defaults.
     *
     * Takes precedence over `experimental.imageResponseLegacyCompatibility`
     * in `next.config.js`.
     *
     * @see https://github.com/vercel/satori#legacy-compatibility
     */
    imageResponse?: ImageResponseLegacyCompatibilityConfig
  }
}

// Inlined from `experimental.imageResponseLegacyCompatibility` by the bundler.
const configLegacyCompatibility: LegacyCompatibilityOptions =
  (process.env.__NEXT_IMAGE_RESPONSE_LEGACY_COMPATIBILITY as
    | LegacyCompatibilityOptions
    | undefined) ?? DEFAULT_IMAGE_RESPONSE_LEGACY_COMPATIBILITY

function importModule(): Promise<
  typeof import('next/dist/compiled/@vercel/og')
> {
  return import(
    process.env.NEXT_RUNTIME === 'edge'
      ? 'next/dist/compiled/@vercel/og/index.edge.js'
      : 'next/dist/compiled/@vercel/og/index.node.js'
  )
}

// `@vercel/og` prefers `sharp` when it's installed, so select resvg explicitly.
const getResvgRasterizer: GetRasterizer = async () =>
  (await importModule()).getResvgRasterizer()

// The Cache Components-specific caching path (and its React Flight and Node
// stream dependencies) lives in a separate module that is only required for
// Node.js Cache Components builds. The `NEXT_RUNTIME` guard matters because
// `__NEXT_CACHE_COMPONENTS` is derived from config, not the per-route runtime,
// so it stays `true` in edge bundles too. A Pages Router edge route that
// renders an `ImageResponse` is valid under Cache Components, and without the
// guard this node-only module would be pulled into that edge bundle and fail to
// compile. (App Router edge routes, including metadata routes, are
// independently rejected at compile time under Cache Components.) Both checks
// fold to constants at build time, so the `require` is eliminated as dead code
// for edge builds and for apps without Cache Components, which keep
// ImageResponse's original streaming behavior.
let getCachedImageResponseBody:
  | typeof import('./cache-image-response').getCachedImageResponseBody
  | undefined
if (
  process.env.NEXT_RUNTIME !== 'edge' &&
  process.env.__NEXT_CACHE_COMPONENTS
) {
  getCachedImageResponseBody = (
    require('./cache-image-response') as typeof import('./cache-image-response')
  ).getCachedImageResponseBody
}

/**
 * The ImageResponse class allows you to generate dynamic images using JSX and CSS.
 * This is useful for generating social media images such as Open Graph images, Twitter cards, and more.
 *
 * Read more: [Next.js Docs: `ImageResponse`](https://nextjs.org/docs/app/api-reference/functions/image-response)
 */
export class ImageResponse extends Response {
  public static displayName = 'ImageResponse'
  constructor(element: ReactElement, options: ImageResponseOptions = {}) {
    const { renderer, experimental, ...ogOptions } = options
    const legacyCompatibility =
      experimental?.imageResponse === false
        ? {}
        : {
            ...configLegacyCompatibility,
            ...experimental?.imageResponse,
          }
    // Resolve Next.js's defaults before the args reach the Cache Components
    // path, so they're part of its cache key.
    const args: OgImageResponseArgs = [
      element,
      {
        ...ogOptions,
        legacyCompatibility,
        rasterizer:
          ogOptions.rasterizer ??
          (renderer === 'sharp' ? undefined : getResvgRasterizer),
      },
    ]

    // Under Cache Components, route the render through the cache so metadata
    // image routes can be statically prerendered. Otherwise stream the rendered
    // image directly from the underlying `@vercel/og` response.
    const readable = getCachedImageResponseBody
      ? getCachedImageResponseBody(args)
      : new ReadableStream({
          async start(controller) {
            const OGImageResponse: typeof import('next/dist/compiled/@vercel/og').ImageResponse =
              // So far we have to manually determine which build to use, as the
              // auto resolving is not working
              (await importModule()).ImageResponse
            const imageResponse = new OGImageResponse(...args) as Response

            if (!imageResponse.body) {
              return controller.close()
            }

            const reader = imageResponse.body.getReader()
            while (true) {
              const { done, value } = await reader.read()
              if (done) {
                return controller.close()
              }
              controller.enqueue(value)
            }
          },
        })

    const headers = new Headers({
      'content-type': 'image/png',
      'cache-control':
        process.env.NODE_ENV === 'development'
          ? 'no-cache, no-store'
          : 'public, max-age=0, must-revalidate',
    })
    if (options.headers) {
      const newHeaders = new Headers(options.headers)
      newHeaders.forEach((value, key) => headers.set(key, value))
    }
    super(readable, {
      headers,
      status: options.status,
      statusText: options.statusText,
    })
  }
}
