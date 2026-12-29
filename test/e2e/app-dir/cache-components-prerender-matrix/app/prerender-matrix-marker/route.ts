import { connection } from 'next/server'
import { readPrerenderId } from '../../components/prerender-marker'

export async function GET() {
  // A control with no prerender: the same function key must produce a new
  // UUID on each request, proving the handler cannot fake entry sharing.
  await connection()
  return Response.json(await readPrerenderId('control'))
}
