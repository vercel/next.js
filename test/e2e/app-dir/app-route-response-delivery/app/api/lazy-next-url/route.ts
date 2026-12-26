import { connection, NextRequest, NextResponse } from 'next/server'

export async function GET(req: NextRequest) {
  await connection()
  if (new URL(req.url).searchParams.get('mode') === 'headers-proto') {
    const protoGet = Headers.prototype.get.call(req.headers, 'x-proto-in')
    const protoHas = Headers.prototype.has.call(req.headers, 'x-proto-in')
    Headers.prototype.set.call(req.headers, 'x-proto-mut', 'first')
    Headers.prototype.append.call(req.headers, 'x-proto-mut', 'second')
    Headers.prototype.delete.call(req.headers, 'x-proto-drop')

    let protoForEachValue: string | null = null
    let protoForEachMatchesParent = false
    Headers.prototype.forEach.call(req.headers, (value, key, parent) => {
      if (key === 'x-proto-mut') {
        protoForEachValue = value
        protoForEachMatchesParent = parent === req.headers
      }
    })

    let directForEachMatchesParent = false
    req.headers.forEach((_value, key, parent) => {
      if (key === 'x-proto-mut') {
        directForEachMatchesParent = parent === req.headers
      }
    })

    return NextResponse.json({
      protoGet,
      protoHas,
      mutated: req.headers.get('x-proto-mut'),
      dropped: Headers.prototype.has.call(req.headers, 'x-proto-drop'),
      protoForEachValue,
      protoForEachMatchesParent,
      directForEachMatchesParent,
      entriesHasMut: Array.from(
        Headers.prototype.entries.call(req.headers)
      ).some(([k, v]) => k === 'x-proto-mut' && v === 'first, second'),
      iteratorHasMut: Array.from(
        Headers.prototype[Symbol.iterator].call(req.headers)
      ).some(([k, v]) => k === 'x-proto-mut' && v === 'first, second'),
    })
  }

  const initialHost = req.headers.get('host')
  req.headers.set('host', 'mutated.invalid')

  const originalPathname = req.nextUrl.pathname
  const originalSearch = req.nextUrl.search
  req.nextUrl.pathname = '/mutated-path'

  return NextResponse.json({
    initialHost,
    originalPathname,
    originalSearch,
    url: req.url,
    mutatedPathname: req.nextUrl.pathname,
  })
}
