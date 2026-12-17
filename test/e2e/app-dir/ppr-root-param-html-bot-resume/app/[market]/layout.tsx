import { cookies } from 'next/headers'
import { Suspense, type ReactNode } from 'react'
import { MarketProvider } from './market-provider'

// A request-time hole in the layout, so the generated shell has postponed
// state independent of the page.
async function Session() {
  const session = (await cookies()).get('session')?.value
  return <p id="session">{`session: ${session ?? 'anonymous'}`}</p>
}

// Root layout below a root param: no shell can be prerendered without knowing
// `market`, so each market's shell is generated on its first request.
export default async function MarketLayout({
  children,
  params,
}: {
  children: ReactNode
  params: Promise<{ market: string }>
}) {
  const { market } = await params
  return (
    <html lang={market}>
      <body>
        <MarketProvider market={market}>
          <Suspense fallback={<p>session loading</p>}>
            <Session />
          </Suspense>
          {children}
        </MarketProvider>
      </body>
    </html>
  )
}
