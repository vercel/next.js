import { connection, NextResponse } from 'next/server'

export async function GET() {
  await connection()
  const res = NextResponse.json({ withCookies: true })
  res.headers.append('set-cookie', 'coupon=50%25; Path=/')
  res.cookies.set('session', 'abc123', { path: '/' })
  res.cookies.set('theme', 'dark', { path: '/' })
  return res
}
