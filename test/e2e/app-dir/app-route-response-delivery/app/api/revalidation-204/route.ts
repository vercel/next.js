import { revalidateTag } from 'next/cache'
import { connection } from 'next/server'

export async function GET() {
  await connection()
  void Promise.resolve().then(() => {
    revalidateTag('app-route-response-delivery:204', 'max')
  })
  return new Response(null, { status: 204 })
}
