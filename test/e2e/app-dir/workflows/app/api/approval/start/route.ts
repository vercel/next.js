import { NextResponse } from 'next/server'
import { start } from 'workflow/api'
import { approvalWorkflow } from '../../../../workflows/order-workflow'

export async function POST(req: Request) {
  const { approver } = await req.json()
  const run = await start(approvalWorkflow, [approver ?? 'default-approver'])
  return NextResponse.json({ runId: run.runId })
}
