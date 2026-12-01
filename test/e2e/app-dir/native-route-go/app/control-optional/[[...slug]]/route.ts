export async function GET(
  _request: Request,
  { params }: { params: Promise<{ slug?: string[] }> }
) {
  return Response.json({ slug: (await params).slug ?? null })
}
