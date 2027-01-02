import { NextRequest } from 'next/server'

export async function GET(req: NextRequest) {
  const trigger = req.headers.get('x-trigger') ?? 'default'
  throw new Error(`intentional route handler error (${trigger})`)
}
