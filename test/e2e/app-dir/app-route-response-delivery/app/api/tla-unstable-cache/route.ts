import { unstable_cache } from 'next/cache'
import { connection, NextResponse } from 'next/server'

// Exercise cold module initialization calling unstable_cache() at top-level await
// (skipped during next build collection phase when runtime server is not running).
const getCachedInit = unstable_cache(
  async () => ({ cachedAtInit: true }),
  ['app-route-response-delivery-tla-init']
)

const initData =
  process.env.NEXT_PHASE === 'phase-production-build'
    ? { cachedAtInit: true }
    : await getCachedInit()

export async function GET() {
  await connection()
  return NextResponse.json(initData)
}
