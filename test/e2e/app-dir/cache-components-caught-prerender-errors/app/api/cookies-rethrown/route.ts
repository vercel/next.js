import { cookies } from 'next/headers'
import { unstable_rethrow } from 'next/navigation'
import { logCaughtError } from '../../../lib/log-caught-error'

export async function GET() {
  try {
    const session = (await cookies()).get('session')?.value ?? null
    return Response.json({ session })
  } catch (error) {
    unstable_rethrow(error)
    logCaughtError('cookies-rethrown', error)
    return Response.json({ error: 'failed' }, { status: 500 })
  }
}
