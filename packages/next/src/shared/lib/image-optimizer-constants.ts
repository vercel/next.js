// Keep this outside server/image-optimizer/: standalone tracing excludes that
// directory when the hosting platform handles image optimization, but
// config.ts and config-shared.ts always need these constants.
// This also runs in image optimizer child processes, so keep it free of imports.

/** The default for `experimental.imgOptTimeoutInSeconds`. */
export const DEFAULT_IMG_OPT_TIMEOUT_IN_SECONDS = 7

/**
 * The default for `experimental.imgOptMaxInputPixels`: 8,192 x 8,192 (2^26).
 * This matches the limit Vercel's image optimization uses, and is a quarter of
 * sharp's own default (0x3FFF x 0x3FFF).
 */
export const DEFAULT_IMG_OPT_MAX_INPUT_PIXELS = 67_108_864

/** The default for `experimental.imgOptMaxPngChunksBeforeIdat`. */
export const DEFAULT_IMG_OPT_MAX_PNG_CHUNKS_BEFORE_IDAT = 1_000

/** The content types that nsio can encode. */
export const NSIO_OUTPUT_MIME_TYPES: readonly string[] = [
  'image/gif',
  'image/jpeg',
  'image/png',
  'image/webp',
]

/**
 * The input formats that nsio allows. These are the same formats that
 * `getSharp()` allows, minus HEIC/HEIF, which is blocked by
 * `imageOptimizerTransform`, and minus SVG, which is never optimized, even
 * with `dangerouslyAllowSVG` (it's passed through instead).
 *
 * nsio throws if it sees an input image that is not allowlisted, which
 * protects against type confusion bugs.
 * e.g. https://github.com/vercel/next.js/security/advisories/GHSA-7qx7-33qx-rqx2
 */
export const NSIO_INPUT_FORMATS = [
  'avif',
  'gif',
  'jpeg',
  'png',
  'tiff',
  'webp',
] as const
