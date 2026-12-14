// In production, handler frames are intentionally printed unsourcemapped
// (the server has no source maps) with install-specific path prefixes that
// we don't want to assert on.
export const normalizeCacheHandlerPaths = (output: string): string =>
  output.replaceAll(/\([^()\s]*(?=throwing-cache-handler\.js)/g, '(')
