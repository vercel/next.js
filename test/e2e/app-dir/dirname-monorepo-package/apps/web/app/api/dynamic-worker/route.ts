import { connection } from 'next/server'
import { runWorker } from 'my-wasm-pkg/lib/run-worker'

export async function GET(request: Request) {
  await connection()
  const name = new URL(request.url).searchParams.get('name') ?? 'a'
  return Response.json({
    concatenated: await runWorker(name, true),
    joined: await runWorker(name, false),
  })
}
