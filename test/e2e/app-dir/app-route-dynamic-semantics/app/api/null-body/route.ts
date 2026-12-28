import { cookies } from 'next/headers'

export async function DELETE() {
  const cookieStore = await cookies()
  cookieStore.delete('ephemeral')
  return new Response(null, { status: 204 })
}
