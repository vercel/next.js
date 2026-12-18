async function handler(request: Request) {
  return Response.json({
    body: await request.text(),
    original: request.headers.get('x-original'),
    added: request.headers.get('x-added-during-proxy'),
    cookie: request.headers.get('cookie'),
  })
}

export {
  handler as GET,
  handler as POST,
  handler as DELETE,
  handler as OPTIONS,
}
