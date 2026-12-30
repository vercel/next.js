export function GET(request) {
  return Response.json({
    forwardedProto: request.headers.get('x-forwarded-proto'),
    protocol: new URL(request.url).protocol,
  })
}
