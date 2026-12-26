import { connection } from 'next/server'

// Logs a marker, so a test can tell when the runtime logs of earlier requests
// should have become available.
export async function GET(request: Request) {
  await connection()
  const marker = new URL(request.url).searchParams.get('marker')
  console.log(`log-marker: ${marker}`)
  return new Response('ok')
}
