export const runtime = 'edge'

export function GET() {
  return new Response('hello from edge')
}
