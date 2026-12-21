// Runs of percent-encoded bytes outside of the ASCII range (0x80-0xFF).
const encodedNonAsciiRegex = /(?:%[89a-f][0-9a-f])+/gi
// A `%` that doesn't start a valid percent-encoded byte.
const malformedEscapeRegex = /%(?![0-9a-f]{2})/i

/**
 * Decodes the percent-encoded non-ASCII characters of a pathname, leaving all
 * other percent-encoded characters as they are. Request pathnames contain
 * non-ASCII characters percent-encoded (e.g. `/%D1%82%D0%B5%D1%81%D1%82`),
 * while build outputs use decoded pathnames (e.g. `/тест`).
 *
 * Only non-ASCII characters are decoded, so an encoded `/` (`%2F`) never
 * becomes a path separator, and decoding the result again (like when parsing
 * route params) decodes every other character exactly once. When the pathname
 * contains a malformed escape or encoded bytes that aren't valid UTF-8, it is
 * returned unchanged.
 *
 * Keep in sync with `decodeNonAsciiPathname` in
 * `packages/next/src/shared/lib/router/utils/non-ascii-pathname.ts`.
 */
export function decodeNonAsciiPathname(pathname: string): string {
  if (!pathname.includes('%') || malformedEscapeRegex.test(pathname)) {
    return pathname
  }

  try {
    return pathname.replace(encodedNonAsciiRegex, (encoded) =>
      decodeURIComponent(encoded)
    )
  } catch {
    return pathname
  }
}
