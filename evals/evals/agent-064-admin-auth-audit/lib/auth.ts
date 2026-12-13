import { cookies } from 'next/headers'

export async function requireAdmin(): Promise<{ userId: string }> {
  const store = await cookies()
  const token = store.get('admin_session')?.value
  if (!token) {
    throw new Error('Unauthorized')
  }
  return { userId: token }
}
