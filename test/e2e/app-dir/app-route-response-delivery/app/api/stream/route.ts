import { connection } from 'next/server'

export async function GET(request: Request) {
  await connection()
  const mode = new URL(request.url).searchParams.get('mode')

  if (mode === 'empty') {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.close()
      },
    })
    return new Response(stream, {
      status: 200,
      headers: {
        'content-type': 'text/plain',
      },
    })
  }

  if (mode === 'locked') {
    const stream = new ReadableStream<Uint8Array>({ start() {} })
    const response = new Response(stream, {
      status: 200,
      headers: {
        'content-type': 'text/plain',
      },
    })
    stream.getReader()
    return response
  }

  if (mode === 'reader-error') {
    const stream = new ReadableStream<Uint8Array>({ start() {} })
    Object.defineProperty(stream, 'getReader', {
      value() {
        throw new TypeError('cannot acquire reader')
      },
    })
    return new Response(stream, {
      status: 200,
      headers: {
        'content-type': 'text/plain',
      },
    })
  }

  if (mode === 'string-chunk') {
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue('not-uint8array')
        controller.close()
      },
    })
    return new Response(stream, {
      status: 200,
      headers: {
        'content-type': 'text/plain',
      },
    })
  }

  const encoder = new TextEncoder()
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      controller.enqueue(encoder.encode('chunk-1:'))
      await new Promise((resolve) => setTimeout(resolve, 15))
      controller.enqueue(encoder.encode('chunk-2'))
      controller.close()
    },
  })
  return new Response(stream, {
    status: 200,
    headers: {
      'content-type': 'text/plain',
      'set-cookie': 'stream_a=1; Path=/, stream_b=2; Path=/',
    },
  })
}
