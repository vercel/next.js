import { connection } from 'next/server'

async function getCachedValue() {
  'use cache'
  return { value: Math.random() }
}

export async function GET() {
  await connection()
  const first = await getCachedValue()
  const second = await getCachedValue()
  return Response.json({ first: first.value, second: second.value })
}
