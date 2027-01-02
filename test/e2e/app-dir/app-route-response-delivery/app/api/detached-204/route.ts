import { connection } from 'next/server'

export async function GET() {
  await connection()
  const takeSocket = (
    globalThis as typeof globalThis & { __takeSocket?: () => void }
  ).__takeSocket
  if (takeSocket) {
    takeSocket()
  }
  return new Response(null, { status: 204 })
}
