import { cookies } from 'next/headers'
import { logCaughtError } from '../../../lib/log-caught-error'

async function getSession() {
  try {
    return (await cookies()).get('session')?.value ?? null
  } catch (error) {
    logCaughtError('cookies-logged', error)
    return null
  }
}

export async function GET() {
  return Response.json({ session: await getSession() })
}
