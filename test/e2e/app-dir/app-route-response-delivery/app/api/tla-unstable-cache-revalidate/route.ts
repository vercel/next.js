import { unstable_cache } from 'next/cache'
import { connection, NextResponse } from 'next/server'

// Exercise cold module initialization calling unstable_cache() during top-level
// await when invoked directly without an upstream requestMeta.incrementalCache
// (skipped during next build collection phase when runtime server is inactive).
const cacheKeyPart = process.env.NEXT_TEST_TLA_CACHE_KEY || 'default'

const getInitData = unstable_cache(
  async () => ({
    source: process.env.NEXT_TEST_TLA_CACHE_LABEL || 'default',
  }),
  ['app-route-response-delivery-tla-revalidate', cacheKeyPart],
  { revalidate: 3600 }
)

const initData =
  process.env.NEXT_PHASE === 'phase-production-build'
    ? { source: 'build' }
    : await getInitData()

export async function GET() {
  await connection()
  return NextResponse.json(initData)
}
