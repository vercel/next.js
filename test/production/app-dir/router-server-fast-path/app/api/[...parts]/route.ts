export async function GET(
  request: Request,
  { params }: { params: Promise<{ parts: string[] }> }
) {
  const url = new URL(request.url)
  return Response.json({
    parts: (await params).parts,
    query: url.searchParams.getAll('q'),
    protocol: url.protocol,
    forwardedHost: request.headers.get('x-forwarded-host'),
  })
}
