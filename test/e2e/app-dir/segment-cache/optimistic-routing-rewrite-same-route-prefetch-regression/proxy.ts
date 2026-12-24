import { NextResponse, type NextRequest } from 'next/server'

// Localized pathnames, as i18n libraries rewrite them: each URL is rewritten
// onto the same [[...path]] route with a different param value.
const REWRITES: Record<string, string> = {
  '/warenkorb': '/cart',
  '/hilfe': '/help',
}

export function proxy(request: NextRequest) {
  return NextResponse.rewrite(
    new URL(REWRITES[request.nextUrl.pathname], request.url)
  )
}

export const config = { matcher: ['/warenkorb', '/hilfe'] }
