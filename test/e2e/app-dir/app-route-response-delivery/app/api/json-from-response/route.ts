import { connection, NextResponse } from 'next/server'

export async function GET() {
  await connection()
  const upstream = new Response(null, {
    status: 422,
    statusText: 'Unprocessable Entity',
    headers: { 'x-upstream': 'preserved' },
  })
  return NextResponse.json({ error: 'invalid_payload' }, upstream)
}
