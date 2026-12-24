import { connection, NextRequest, NextResponse } from 'next/server'

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ slug: string }> }
) {
  await connection()
  const { slug } = await context.params
  return NextResponse.json({
    slug,
    query: req.nextUrl.searchParams.get('q'),
  })
}
