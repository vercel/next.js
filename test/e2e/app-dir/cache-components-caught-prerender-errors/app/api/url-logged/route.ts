import { logCaughtError } from '../../../lib/log-caught-error'

export async function GET(request: Request) {
  try {
    return Response.json({ query: new URL(request.url).searchParams.get('q') })
  } catch (error) {
    logCaughtError('url-logged', error)
    return Response.json({ error: 'failed' }, { status: 500 })
  }
}
