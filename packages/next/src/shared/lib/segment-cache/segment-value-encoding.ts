import type { Segment as FlightRouterStateSegment } from '../app-router-types'

type Opaque<K, T> = T & { __brand: K }

export type SegmentRequestKeyPart = Opaque<'SegmentRequestKeyPart', string>
export type SegmentRequestKey = Opaque<'SegmentRequestKey', string>

export const ROOT_SEGMENT_REQUEST_KEY = '' as SegmentRequestKey
export const HEAD_REQUEST_KEY = '/_head' as SegmentRequestKey

export function createSegmentRequestKeyPart(
  segment: FlightRouterStateSegment
): SegmentRequestKeyPart {
  if (typeof segment === 'string') {
    return (
      segment === '/_not-found'
        ? '_not-found'
        : encodeToFilesystemAndURLSafeString(segment)
    ) as SegmentRequestKeyPart
  }

  return `$${segment[2]}$${encodeToFilesystemAndURLSafeString(segment[0])}` as SegmentRequestKeyPart
}

export function appendSegmentRequestKeyPart(
  parentRequestKey: SegmentRequestKey,
  parallelRouteKey: string,
  childRequestKeyPart: SegmentRequestKeyPart
): SegmentRequestKey {
  const slotKey =
    parallelRouteKey === 'children'
      ? childRequestKeyPart
      : `@${encodeToFilesystemAndURLSafeString(parallelRouteKey)}/${childRequestKeyPart}`
  return `${parentRequestKey}/${slotKey}` as SegmentRequestKey
}

let utf8Encoder: TextEncoder | undefined

function encodeToFilesystemAndURLSafeString(value: string) {
  if (/^[a-zA-Z0-9\-_@]+$/.test(value)) {
    return value
  }
  const isLatin1 = !/[\u0100-\uffff]/.test(value)
  let binary = value
  if (!isLatin1) {
    const bytes = (utf8Encoder ??= new TextEncoder()).encode(value)
    binary = ''
    for (let i = 0; i < bytes.length; i++) {
      binary += String.fromCharCode(bytes[i])
    }
  }
  const base64url = btoa(binary)
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')
  return (isLatin1 ? '!' : '!!') + base64url
}

export function convertSegmentPathToStaticExportFilename(
  segmentPath: string
): string {
  return `__next${segmentPath.replace(/\//g, '.')}.txt`
}
