import { connection, NextResponse } from 'next/server'

export async function GET() {
  await connection()
  return NextResponse.json(
    { ok: true, count: 42 },
    {
      status: 201,
      headers: { 'x-custom': 'buffered' },
    }
  )
}
