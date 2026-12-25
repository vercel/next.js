export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

console.log('evaluated handler: dynamic')

export function GET() {
  return new Response('dynamic')
}
