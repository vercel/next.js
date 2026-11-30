export const dynamic = 'force-static'

export function GET() {
  return new Response(`${process.env.RELEASE_VERSION}|||`, {
    status: 201,
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      'x-release-path': '/version-ts.txt',
    },
  })
}

export function HEAD() {
  return new Response(null, { status: 202 })
}
