import { connection } from 'next/server'

export async function GET() {
  await connection()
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
