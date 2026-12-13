import { NextResponse } from 'next/server'
import { writeRecord } from '@/lib/store'

export async function POST(request: Request) {
  const body = await request.json()
  await writeRecord(`export:${Date.now()}`, body)
  return NextResponse.json({ ok: true })
}
