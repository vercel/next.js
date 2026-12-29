// Control: same GET as /stream, but with an explicit bodyless HEAD export,
// so a HEAD request never runs the streaming GET handler.
export { GET } from '../stream/route'

export function HEAD() {
  return new Response(null)
}
