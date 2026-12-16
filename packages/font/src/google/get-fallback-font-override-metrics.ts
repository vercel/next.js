import type { AdjustFontFallback } from 'next/font'
// Keep an explicit return type below: this import only has types on warm builds.
// @ts-ignore
import { calculateSizeAdjustValues } from 'next/dist/server/font-utils'
// @ts-ignore
import * as Log from 'next/dist/build/output/log'

/**
 * Get precalculated fallback font metrics for the Google Fonts family.
 *
 * TODO:
 * We might want to calculate these values with fontkit instead (like in next/font/local).
 * That way we don't have to update the precalculated values every time a new font is added to Google Fonts.
 */
export function getFallbackFontOverrideMetrics(
  fontFamily: string
): AdjustFontFallback | undefined {
  try {
    const { ascent, descent, lineGap, fallbackFont, sizeAdjust } =
      calculateSizeAdjustValues(fontFamily)
    return {
      fallbackFont,
      ascentOverride: `${ascent}%`,
      descentOverride: `${descent}%`,
      lineGapOverride: `${lineGap}%`,
      sizeAdjust: `${sizeAdjust}%`,
    }
  } catch {
    Log.error(
      `Failed to find font override values for font \`${fontFamily}\`. Skipping generating a fallback font.\n` +
        `To silence this warning, set \`adjustFontFallback: false\` (optionally with a \`fallback\` list) in the \`${fontFamily}\` font options.\n` +
        `Learn more: https://nextjs.org/docs/app/api-reference/components/font#adjustfontfallback`
    )
  }
}
