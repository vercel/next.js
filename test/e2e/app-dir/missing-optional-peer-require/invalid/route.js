import fixture from 'optional-peer-fixture/invalid.cjs'
import missing from 'optional-peer-fixture/invalid.mjs'

export const runtime = 'nodejs'

export function GET() {
  return Response.json({
    required: fixture.loadRequired(),
    invalidSubpath: fixture.loadInvalidSubpath(),
    missing,
  })
}
