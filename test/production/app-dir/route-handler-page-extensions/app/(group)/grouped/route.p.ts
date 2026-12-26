import { connection } from 'next/server'

async function getCachedGroupedValue() {
  'use cache'
  return { label: 'grouped', value: Math.random() }
}

export async function GET() {
  await connection()
  const data = await getCachedGroupedValue()
  return Response.json(data)
}
