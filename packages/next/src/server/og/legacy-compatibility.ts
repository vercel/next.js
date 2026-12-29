import type { LegacyCompatibilityOptions } from 'next/dist/compiled/@vercel/og/satori'

export type ImageResponseLegacyCompatibilityConfig =
  | LegacyCompatibilityOptions
  | false

/**
 * The layout behaviors of satori 0.33, which `ImageResponse` used before
 * `@vercel/og` 1.3.0. Newer satori versions default to browser-like behavior
 * instead, which changes the layout of many existing images.
 */
export const DEFAULT_IMAGE_RESPONSE_LEGACY_COMPATIBILITY: Required<LegacyCompatibilityOptions> =
  {
    display: 'flex',
    boxSizing: 'border-box',
    position: 'relative',
    borderStyle: 'solid',
    flexShrink: 0,
    minSize: 0,
    alignContent: 'flex-start',
    svgSize: 'viewBox',
    svgAspectRatio: 'stretch',
  }

/**
 * Resolves `experimental.imageResponseLegacyCompatibility`: `false` opts into
 * every new satori default, and an object overrides individual defaults.
 */
export function resolveImageResponseLegacyCompatibility(
  config: ImageResponseLegacyCompatibilityConfig | undefined
): LegacyCompatibilityOptions {
  if (config === false) {
    return {}
  }
  return { ...DEFAULT_IMAGE_RESPONSE_LEGACY_COMPATIBILITY, ...config }
}
