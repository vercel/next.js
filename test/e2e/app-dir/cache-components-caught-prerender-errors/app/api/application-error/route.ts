import { unstable_rethrow } from 'next/navigation'
import { logCaughtError } from '../../../lib/log-caught-error'

export async function GET() {
  try {
    throw new Error('application failure')
  } catch (error) {
    unstable_rethrow(error)
    logCaughtError('application-error', error)
    return Response.json({ handled: true })
  }
}
