import { connection } from 'next/server'
import { read } from '../../fixtures/app'

export async function GET() {
  // Read the emitted file at request time rather than at build time.
  await connection()
  return new Response(read())
}
