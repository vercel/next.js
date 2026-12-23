import { cookies } from 'next/headers'

export async function GET() {
  const session = (await cookies()).get('session')?.value ?? null
  return Response.json({ session })
}
