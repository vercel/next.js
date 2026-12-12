import { NextRequest, NextResponse } from 'next/server'

// webpack emits this entry as `app/index/index/handler/route.js`, which differs
// from the page key, so the adapter must read it from the manifest.
export function GET(req: NextRequest) {
  return NextResponse.json({ url: req.url.toString() })
}
