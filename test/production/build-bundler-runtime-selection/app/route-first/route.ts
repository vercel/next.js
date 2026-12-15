import { connection } from 'next/server'
import { ExternalHead } from 'external-head'

export async function GET() {
  // Render at request time, so the route module (and the external package)
  // load in the started server.
  await connection()
  return new Response(typeof ExternalHead)
}
