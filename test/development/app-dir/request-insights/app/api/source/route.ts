export function GET() {
  return Response.json({ source: 'app-route' })
}

export function POST() {
  return Response.json({ source: 'app-route', method: 'POST' })
}
