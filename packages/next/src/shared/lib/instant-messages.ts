export const UNRENDERED_SEGMENT_EXPLANATION =
  'Next.js did not reach part of the route during its validation render. The route can still render normally.'

export function createUnrenderedSegmentError(
  route: string,
  missingFiles: readonly string[],
  cause?: Error
): Error {
  let message = `Route "${route}": Could not validate that a segment in your UI has instant navigation.`
  if (missingFiles.length > 0) {
    const label =
      missingFiles.length === 1 ? 'Affected segment' : 'Affected segments'
    message +=
      `\n\n${UNRENDERED_SEGMENT_EXPLANATION}` +
      `\n\n${label}:\n${missingFiles.map((p) => `  ${p}`).join('\n')}` +
      `\n\nWays to fix this:` +
      `\n  - [render] Render the segment` +
      `\n  - [ignore] Set \`export const instant = false\` in the listed page or layout to skip validation for that segment` +
      `\n\nLearn more: https://nextjs.org/docs/messages/instant-unrendered-segment`
  }
  return new Error(message, cause === undefined ? undefined : { cause })
}

export function createLinkPrefetchPartialError(pathname: string): Error {
  return new Error(
    `Next.js encountered dynamic data during prefetching for "${pathname}".\n\n` +
      `This will lead to slower, more expensive prefetches.\n\n` +
      `Ways to fix this:\n` +
      `  - [upgrade] Opt into Partial Prefetching by exporting \`const prefetch = 'partial'\` from the page or layout, or by setting \`partialPrefetching: true\` in next.config to opt the whole app in\n` +
      `  - [disable] Remove \`prefetch={true}\` or \`prefetch="navigation"\` from the <Link> to use the default prefetch\n` +
      `  - [ignore] Set \`export const instant = false\` to opt the route out of instant-navigation validation\n\n` +
      `Learn more: https://nextjs.org/docs/messages/instant-link-prefetch-partial`
  )
}

export function getShortLivedCacheDocsUrl(
  scope: 'body' | 'metadata' | 'viewport',
  fullyStatic: boolean
): string {
  const page = fullyStatic ? 'static-short-lived-cache' : 'short-lived-cache'
  const section = scope === 'body' ? 'route-content' : scope
  return `https://nextjs.org/docs/messages/${page}#${section}`
}
