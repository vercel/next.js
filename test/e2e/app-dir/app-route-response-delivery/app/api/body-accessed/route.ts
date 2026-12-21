import { connection, NextResponse } from 'next/server'

export async function GET() {
  await connection()
  const res = NextResponse.json({ fallback: 'streamed' })
  // Accessing .body must invalidate the buffered string fast path cleanly.
  const hasStream = res.body instanceof ReadableStream
  res.headers.set('x-had-stream', String(hasStream))
  return res
}
