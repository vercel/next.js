// WARNING: This module is publicly exposed as
// `next/experimental/image-optimizer-transform` and consumed outside this repo,
// so its location and export surface are a stable contract. Please keep this
// module lightweight with very few imports since it runs in a child process.
// Please do NOT add new imports without considering their impact on its
// dependency graph.
import isAnimated from 'next/dist/compiled/is-animated'
import { detectContentType } from './detect-content-type'
import {
  AVIF,
  BMP,
  GIF,
  HEIC,
  ICNS,
  ICO,
  JPEG,
  JXL,
  PNG,
  SVG,
  TIFF,
  WEBP,
} from './image-type'
import { getImageEtag } from './extract-etag'
import { getMaxAge } from './get-max-age'
import { ImageError } from './image-error'
import { validatePngChunks } from './validate-png-chunks'
import { getSharp, optimizeImage } from './sharp'
import { nsioOptimizeImage } from './nsio'
import { DEFAULT_IMG_OPT_TIMEOUT_IN_SECONDS } from '../../shared/lib/image-optimizer-constants'

export { ImageError }
export { getMaxAge }
export { getSharp }

const ANIMATABLE_TYPES = [WEBP, PNG, GIF]
const BYPASS_TYPES = [SVG, ICO, ICNS, BMP, JXL, HEIC, TIFF]

// sharp's `limitInputPixels` caps total area (width x height) but doesn't
// account for long, narrow PNG images. While libpng does have a cap per axis
// of 1 million pixels, that's significantly larger than other image formats.
// So we reduced this per-axis cap to 2^16 pixels to make PNG match JPEG cap
// and ensure greater protection against excessively large images in memory.
// https://github.com/pnggroup/libpng/blob/v1.6.58/libpng-manual.txt#L660
// https://www.w3.org/Graphics/JPEG/itu-t81.pdf#page=40
const MAX_PNG_DIMENSION = 65_535

// sharp's default `limitInputPixels` (0x3FFF * 0x3FFF), used when
// `maxInputPixels` isn't set.
const SHARP_DEFAULT_INPUT_PIXEL_LIMIT = 268_402_689

// `limitInputPixels` assumes roughly 4 bytes of memory per source pixel, but
// libheif decodes the full AVIF raster before resizing and uses 23-34 bytes per
// source pixel. A few-KB AVIF that passes the default pixel limit can then
// need several GB to decode. Divide the pixel limit for AVIF sources so that
// the memory it permits stays close to what the limit permits for other
// formats.
const AVIF_INPUT_PIXEL_LIMIT_DIVISOR = 8

export interface ImageUpstream {
  buffer: Buffer
  contentType: string | null | undefined
  cacheControl: string | null | undefined
  etag: string
}

export interface ImageOptimizerTransformParams {
  href: string
  width: number
  quality: number
  mimeType: string
}

export interface ImageOptimizerTransformLogger {
  error(...args: unknown[]): void
  warnOnce(message: string): void
}

// This intentionally doesn't reference `NextConfigComplete`, whose normalized
// shape is an internal detail. `getImageOptimizerTransformOptions` in
// `../image-optimizer` maps the Next.js config onto these options.
export interface ImageOptimizerTransformOptions {
  /** Allows SVG sources. Defaults to `false`. */
  dangerouslyAllowSVG?: boolean
  /** The minimum `maxAge` of the result, in seconds. Defaults to `0`. */
  minimumCacheTTL?: number
  /**
   * With sharp, the number of libvips threads used for each image. With
   * `safeImageOptimization`, the maximum number of images optimized in
   * parallel.
   */
  concurrency?: number | null
  /** Enables or disables the libvips operation cache. */
  operationCache?: boolean | null
  /** The maximum number of pixels in a source image. */
  maxInputPixels?: number
  /** Passed to sharp as `sequentialRead`. */
  sequentialRead?: boolean | null
  /** Per-image processing timeout. Defaults to `7`. */
  timeoutInSeconds?: number
  /** Encodes JPEG output with mozjpeg. Defaults to `true`. */
  mozjpeg?: boolean
  /**
   * Optimizes with `@next/safe-image-optimization` (nsio) instead of sharp.
   * Defaults to `false`.
   */
  safeImageOptimization?: boolean
  /**
   * With `safeImageOptimization`, this stops in-progress work (killing the
   * worker process or thread). sharp can't be interrupted.
   *
   * If optimization fails after `signal` aborts, the transform rejects with
   * `signal.reason` instead of falling back to the unoptimized image.
   */
  signal?: AbortSignal
  logger?: ImageOptimizerTransformLogger
}

export interface ImageOptimizerResult {
  buffer: Buffer
  contentType: string
  maxAge: number
  etag: string
  upstreamEtag: string
  /**
   * `true` when `buffer` was transformed. `false` when the upstream image was
   * passed through (animated, a bypassed type, or optimization failed).
   */
  optimized: boolean
  error?: unknown
}

export async function imageOptimizerTransform(
  imageUpstream: ImageUpstream,
  paramsResult: ImageOptimizerTransformParams,
  opts: ImageOptimizerTransformOptions = {}
): Promise<ImageOptimizerResult> {
  const { href, quality, width, mimeType } = paramsResult
  const { buffer: upstreamBuffer, etag: upstreamEtag } = imageUpstream
  const { dangerouslyAllowSVG = false, minimumCacheTTL = 0 } = opts
  // `??` instead of a destructuring default, so that `null` is also replaced
  const timeoutInSeconds =
    opts.timeoutInSeconds ?? DEFAULT_IMG_OPT_TIMEOUT_IN_SECONDS
  const maxAge = Math.max(
    minimumCacheTTL,
    getMaxAge(imageUpstream.cacheControl)
  )
  const upstreamType = await detectContentType(upstreamBuffer)

  if (
    !upstreamType ||
    !upstreamType.startsWith('image/') ||
    upstreamType.includes(',')
  ) {
    opts.logger?.error(
      "The requested resource isn't a valid image for",
      href,
      'received',
      upstreamType
    )
    throw new ImageError(400, "The requested resource isn't a valid image.")
  }
  if (upstreamType.startsWith('image/svg') && !dangerouslyAllowSVG) {
    opts.logger?.error(
      `The requested resource "${href}" has type "${upstreamType}" but dangerouslyAllowSVG is disabled. Consider adding the "unoptimized" property to the <Image>.`
    )
    throw new ImageError(
      400,
      '"url" parameter is valid but image type is not allowed'
    )
  }
  if (upstreamType === PNG) {
    validatePngChunks(upstreamBuffer)
  }
  if (ANIMATABLE_TYPES.includes(upstreamType) && isAnimated(upstreamBuffer)) {
    opts.logger?.warnOnce(
      `The requested resource "${href}" is an animated image so it will not be optimized. Consider adding the "unoptimized" property to the <Image>.`
    )
    return {
      buffer: upstreamBuffer,
      contentType: upstreamType,
      maxAge,
      etag: upstreamEtag,
      upstreamEtag,
      optimized: false,
    }
  }
  if (BYPASS_TYPES.includes(upstreamType)) {
    return {
      buffer: upstreamBuffer,
      contentType: upstreamType,
      maxAge,
      etag: upstreamEtag,
      upstreamEtag,
      optimized: false,
    }
  }

  let contentType: string

  if (mimeType) {
    contentType = mimeType
  } else if (upstreamType === WEBP || upstreamType === AVIF) {
    // Downlevel WebP and AVIF when the client does not advertise support.
    contentType = JPEG
  } else {
    contentType = upstreamType
  }

  try {
    if (upstreamType === PNG && !opts.safeImageOptimization) {
      if (
        upstreamBuffer.length < 33 ||
        upstreamBuffer.readUInt32BE(8) !== 13 ||
        upstreamBuffer.toString('latin1', 12, 16) !== 'IHDR'
      ) {
        throw new ImageError(400, 'Invalid PNG header: missing IHDR chunk')
      }
      const pngWidth = upstreamBuffer.readUInt32BE(16)
      if (pngWidth > MAX_PNG_DIMENSION) {
        throw new ImageError(400, `Invalid PNG width: ${pngWidth} pixels`)
      }
      const pngHeight = upstreamBuffer.readUInt32BE(20)
      if (pngHeight > MAX_PNG_DIMENSION) {
        throw new ImageError(400, `Invalid PNG height: ${pngHeight} pixels`)
      }
    }
    const optimizeOpts = {
      ...opts,
      buffer: upstreamBuffer,
      contentType,
      quality,
      width,
      timeoutInSeconds,
    }
    if (upstreamType === AVIF && !opts.safeImageOptimization) {
      optimizeOpts.maxInputPixels = Math.floor(
        (opts.maxInputPixels ?? SHARP_DEFAULT_INPUT_PIXEL_LIMIT) /
          AVIF_INPUT_PIXEL_LIMIT_DIVISOR
      )
    }
    const optimizedBuffer = opts.safeImageOptimization
      ? await nsioOptimizeImage(optimizeOpts)
      : await optimizeImage(optimizeOpts)
    return {
      buffer: optimizedBuffer,
      contentType,
      maxAge,
      etag: getImageEtag(optimizedBuffer),
      upstreamEtag,
      optimized: true,
    }
  } catch (error) {
    // Only an abort rejects. Other failures still fall back, even if the signal
    // happened to abort around the same time.
    if (opts.signal?.aborted && error === opts.signal.reason) {
      throw error
    }
    // If we fail to optimize, fallback to the original image
    return {
      buffer: upstreamBuffer,
      contentType: upstreamType,
      maxAge: minimumCacheTTL,
      etag: upstreamEtag,
      upstreamEtag,
      optimized: false,
      error,
    }
  }
}
