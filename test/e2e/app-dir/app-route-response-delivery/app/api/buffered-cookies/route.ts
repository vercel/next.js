import { connection, NextResponse } from 'next/server'

export async function GET() {
  await connection()
  const res = NextResponse.json({ withCookies: true })
  res.cookies.set('session', 'abc123', { path: '/' })
  res.cookies.set('theme', 'dark', { path: '/' })
  return res
}
