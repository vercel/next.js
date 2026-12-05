import { Suspense } from 'react'
import { connection } from 'next/server'
import { QueryDisplay } from './query-display'

/**
 * A dynamic page that does not read searchParams. Its server output depends
 * on nothing in the URL, so it can be kept across a query-only navigation;
 * the client component below still sees the new query. The static header
 * is in the page's static data, and the token isn't.
 */
export default function Page() {
  return (
    <>
      <p id="query-page-static">Query page static header</p>
      <Suspense fallback={<p>Loading server token...</p>}>
        <ServerToken />
        <QueryDisplay />
      </Suspense>
    </>
  )
}

async function ServerToken() {
  await connection()
  return <p id="server-token">{`Server token: ${Math.random()}`}</p>
}
