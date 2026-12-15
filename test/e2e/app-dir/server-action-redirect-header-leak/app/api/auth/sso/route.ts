export function GET(request: Request) {
  if (new URL(request.url).searchParams.get('case') === 'local') {
    return Response.redirect(new URL('/destination', request.url), 307)
  }

  return Response.redirect(
    process.env.SSO_REDIRECT_TARGET ??
      'http://127.0.0.1:4000/authorize?case=chain',
    307
  )
}
