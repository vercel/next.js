import { NextResponse } from 'next/server'
import { getRun } from 'workflow/api'
import { getWorld } from 'workflow/runtime'

export async function GET(req: Request) {
  const url = new URL(req.url)
  const runId = url.searchParams.get('runId')
  if (!runId) {
    return NextResponse.json({ error: 'missing runId' }, { status: 400 })
  }
  const run = getRun(runId)
  const status = await run.status
  if (status === 'completed') {
    const result = await run.returnValue
    return NextResponse.json({ status, result })
  }
  const world = await getWorld()
  const hooks = await world.hooks.list({ runId })
  const token = hooks.data[0]?.token ?? null
  return NextResponse.json({ status, token })
}
