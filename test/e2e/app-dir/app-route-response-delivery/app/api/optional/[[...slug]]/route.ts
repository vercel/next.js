import { connection, NextRequest, NextResponse } from 'next/server'

export async function GET(
  _req: NextRequest,
  context: { params: Promise<{ slug?: string[] }> }
) {
  await connection()
  const params = await context.params
  return NextResponse.json({ slug: params.slug ?? null })
}
