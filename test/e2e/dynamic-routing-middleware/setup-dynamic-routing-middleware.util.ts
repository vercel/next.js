import { isNextDev, nextTestSetup } from 'e2e-utils'
import { join } from 'path'

export function setupDynamicRoutingMiddleware() {
  const { next, isTurbopack } = nextTestSetup({
    files: join(__dirname, '../dynamic-routing'),
    skipStart: true,
    disableAutoSkewProtection: true,
  })

  beforeAll(async () => {
    await next.patchFile(
      'middleware.js',
      `
import { NextResponse } from 'next/server'
export default function middleware() {
  return NextResponse.next()
}
`
    )
    await next.start()
  })

  return { next, isNextDev, isTurbopack, middlewareEnabled: true }
}
