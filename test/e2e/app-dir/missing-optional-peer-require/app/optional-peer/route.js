import fixture from 'optional-peer-fixture'

export const runtime = 'nodejs'

export function GET(request) {
  if (new URL(request.url).searchParams.has('loadMissing')) {
    try {
      fixture.loadMissing()
    } catch (error) {
      return Response.json({ code: error.code, message: error.message })
    }
    return Response.json({ unexpectedSuccess: true })
  }
  return Response.json({ installed: fixture.loadInstalled() })
}
