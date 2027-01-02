export const dynamic = 'force-dynamic'

export async function GET() {
  const takeSocket = (
    globalThis as typeof globalThis & { __takeSocket?: () => void }
  ).__takeSocket
  if (takeSocket) {
    takeSocket()
  }
  return new Response(null, { status: 204 })
}
