export function GET() {
  return new Response('Fixture: upstream unavailable', { status: 503 })
}
