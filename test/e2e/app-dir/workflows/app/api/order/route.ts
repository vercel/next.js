import { NextResponse } from 'next/server'
import { start } from 'workflow/api'
import { processOrderWorkflow } from '../../../workflows/order-workflow'

export async function POST(req: Request) {
  const { id, amount, discountPct } = await req.json()
  const run = await start(processOrderWorkflow, [id, amount, discountPct])
  const result = await run.returnValue
  return NextResponse.json({ runId: run.runId, result })
}
