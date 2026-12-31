import { connection } from 'next/server'
import { runRootWorker } from '../../../../../root-launcher.js'

export async function GET(request: Request) {
  await connection()
  const name = new URL(request.url).searchParams.get('name') ?? 'a'
  return Response.json({ result: await runRootWorker(name) })
}
