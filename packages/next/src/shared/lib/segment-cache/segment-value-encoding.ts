import type { Segment as FlightRouterStateSegment } from '../app-router-types'

// TypeScript trick to simulate opaque types, like in Flow.
type Opaque<K, T> = T & { __brand: K }

export type SegmentRequestKeyPart = Opaque<'SegmentRequestKeyPart', string>
export type SegmentRequestKey = Opaque<'SegmentRequestKey', string>

export const ROOT_SEGMENT_REQUEST_KEY = '' as SegmentRequestKey

export const HEAD_REQUEST_KEY = '/_head' as SegmentRequestKey

export function createSegmentRequestKeyPart(
  segment: FlightRouterStateSegment
): SegmentRequestKeyPart {
  if (typeof segment === 'string') {
    const safeName =
      // TODO: FlightRouterState encodes Not Found routes as "/_not-found".
      // But params typically don't include the leading slash. We should use
      // a different encoding to avoid this special case.
      segment === '/_not-found'
        ? '_not-found'
        : encodeToFilesystemAndURLSafeString(segment)
    // Since this is not a dynamic segment, it's fully encoded. It does not
    // need to be "hydrated" with a param value.
    return safeName as SegmentRequestKeyPart
  }

  const name = segment[0]
  const paramType = segment[2]
  const safeName = encodeToFilesystemAndURLSafeString(name)

  const encodedName = '$' + paramType + '$' + safeName
  return encodedName as SegmentRequestKeyPart
}

export function appendSegmentRequestKeyPart(
  parentRequestKey: SegmentRequestKey,
  parallelRouteKey: string,
  childRequestKeyPart: SegmentRequestKeyPart
): SegmentRequestKey {
  // Aside from being filesystem safe, segment keys are also designed so that
  // each segment and parallel route creates its own subdirectory. Roughly in
  // the same shape as the source app directory. This is mostly just for easier
  // debugging (you can open up the build folder and navigate the output); if
  // we wanted to do we could just use a flat structure.

  // Omit the parallel route key for children, since this is the most
  // common case. Saves some bytes (and it's what the app directory does).
  const slotKey =
    parallelRouteKey === 'children'
      ? childRequestKeyPart
      : `@${encodeToFilesystemAndURLSafeString(parallelRouteKey)}/${childRequestKeyPart}`
  return (parentRequestKey + '/' + slotKey) as SegmentRequestKey
}

// Matches the most common characters found in a route param (`[a-zA-Z0-9\-_@]+`).
// It excludes anything that might not be cross-platform filesystem compatible,
// like `|`. It does not need to be precise because the fallback is to
// base64url-encode the whole parameter, which is fine; we just don't do it by
// default for compactness, and for easier debugging.
let utf8Encoder: TextEncoder | undefined

function encodeToFilesystemAndURLSafeString(value: string) {
  let isSimple = value.length > 0
  let isLatin1 = true
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code > 0xff) {
      isSimple = false
      isLatin1 = false
      break
    }
    if (
      isSimple &&
      !(
        (code >= 0x30 && code <= 0x39) || // 0-9
        (code >= 0x40 && code <= 0x5a) || // @, A-Z
        (code >= 0x61 && code <= 0x7a) || // a-z
        code === 0x2d || // -
        code === 0x5f // _
      )
    ) {
      isSimple = false
    }
  }
  if (isSimple) {
    return value
  }
  // If there are any unsafe characters, base64url-encode the entire value.
  // Latin-1 strings (code points <= 0xFF) go straight to `btoa` with a single
  // `!` prefix, preserving exact base output and byte length (avoiding UTF-8
  // expansion hitting filesystem name limits on long Latin-1 segments).
  // Strings containing non-Latin-1 characters (> 0xFF) are UTF-8 encoded first
  // because `btoa` throws outside Latin-1, and use a `!!` prefix so they can
  // never collide with any Latin-1 base64url output.
  let binary = value
  if (!isLatin1) {
    const bytes = (utf8Encoder ??= new TextEncoder()).encode(value)
    binary = ''
    for (let i = 0; i < bytes.length; i++) {
      binary += String.fromCharCode(bytes[i])
    }
  }
  const base64url = btoa(binary)
    .replace(/\+/g, '-') // Replace '+' with '-'
    .replace(/\//g, '_') // Replace '/' with '_'
    .replace(/=+$/, '') // Remove trailing '='
  return (isLatin1 ? '!' : '!!') + base64url
}

export function convertSegmentPathToStaticExportFilename(
  segmentPath: string
): string {
  // Replace both forward slashes and backslashes with dots. On Windows,
  // `path.relative()` returns backslash-separated paths, so the segment path
  // may contain backslashes even though the canonical separator is '/'.
  return `__next${segmentPath.replace(/[/\\]/g, '.')}.txt`
}
