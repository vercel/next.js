import { connection } from 'next/server'
import { listRoot } from '../../../../root-lister.js'

export async function GET() {
  await connection()
  return Response.json(listRoot())
}
