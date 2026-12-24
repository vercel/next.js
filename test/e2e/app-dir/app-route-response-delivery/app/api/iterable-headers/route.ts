import { connection, NextResponse } from 'next/server'

function makeIterableHeaders(value: string): HeadersInit {
  return {
    *[Symbol.iterator]() {
      yield ['x-iterable', value]
    },
  } as unknown as HeadersInit
}

export async function GET(request: Request) {
  await connection()
  const kind = new URL(request.url).searchParams.get('kind')

  if (kind === 'response') {
    return new Response('from-response', {
      headers: makeIterableHeaders('from-response'),
    })
  }

  if (kind === 'response-json') {
    return Response.json(
      { kind: 'response-json' },
      { headers: makeIterableHeaders('from-response-json') }
    )
  }

  if (kind === 'next') {
    return new NextResponse('from-next', {
      headers: makeIterableHeaders('from-next'),
    })
  }

  if (kind === 'next-json') {
    return NextResponse.json(
      { kind: 'next-json' },
      { headers: makeIterableHeaders('from-next-json') }
    )
  }

  const inner = NextResponse.json(
    { ok: true },
    { status: 201, headers: { 'x-inner': 'yes' } }
  )
  const statusGet = Object.getOwnPropertyDescriptor(
    Response.prototype,
    'status'
  )!.get!
  const headersGet = Object.getOwnPropertyDescriptor(
    Response.prototype,
    'headers'
  )!.get!
  const cloned = Response.prototype.clone.call(inner)
  const text = await Response.prototype.text.call(inner)
  const clonedText = await cloned.text()

  const liveBlobRes = new NextResponse('hello')
  const liveBlobHeaders = liveBlobRes.headers
  const liveBlobPromise = liveBlobRes.blob()
  liveBlobHeaders.set('content-type', 'text/csv')
  const liveBlobType = (await liveBlobPromise).type

  return NextResponse.json({
    status: statusGet.call(inner),
    header: headersGet.call(inner).get('x-inner'),
    sameHeaders: headersGet.call(inner) === inner.headers,
    text,
    clonedText,
    bodyUsed: inner.bodyUsed,
    liveBlobType,
  })
}
