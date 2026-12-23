import { revalidateTag } from 'next/cache'
import { connection, NextResponse } from 'next/server'

export async function GET() {
  await connection()
  revalidateTag('app-route-response-delivery:buffered', 'max')
  return NextResponse.json({
    revalidated: true,
    // Large enough to trigger default compression middleware threshold.
    padding: 'x'.repeat(2048),
  })
}
