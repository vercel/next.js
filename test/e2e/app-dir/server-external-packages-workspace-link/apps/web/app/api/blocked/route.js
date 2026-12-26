import * as blocked from 'my-blocked-pkg'
import { stub } from 'my-blocked-pkg/redirected'
import { stub as virtualStub } from 'my-blocked-pkg/virtual'

export async function GET() {
  return Response.json({ blocked: typeof blocked, stub, virtualStub })
}
