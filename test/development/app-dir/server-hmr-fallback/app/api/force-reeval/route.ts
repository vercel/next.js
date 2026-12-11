import { SHARED } from '../../shared'

export function GET() {
  return Response.json({ shared: SHARED })
}
