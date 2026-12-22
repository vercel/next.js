import { getShortStaleValue } from '../cache'

export async function GET() {
  return new Response(await getShortStaleValue())
}
