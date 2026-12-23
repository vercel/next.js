export const runtime = 'edge'
export const dynamic = 'force-dynamic'

export function GET(request) {
  return Response.json({
    url: request.url,
    basePath: request.nextUrl.basePath,
    pathname: request.nextUrl.pathname,
    href: request.nextUrl.href,
  })
}
