import { NextResponse } from 'next/server'
import { insertAuditEvent } from '@/lib/db'

export async function GET() {
  await insertAuditEvent('orders-list', 'all')
  return NextResponse.json({ orders: [] })
}

export async function POST(request: Request) {
  const { ids } = (await request.json()) as { ids: string[] }
  ids.forEach((id) => {
    void insertAuditEvent('order-created', id)
  })
  return NextResponse.json({ ok: true })
}
