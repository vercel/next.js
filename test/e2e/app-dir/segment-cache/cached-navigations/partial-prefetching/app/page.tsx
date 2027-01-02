import Link from 'next/link'
import { LinkAccordion } from '../components/link-accordion'

export default function Home() {
  return (
    <main>
      <h1>Home</h1>
      <h2>Runtime prefetchable</h2>
      <ul>
        <li>
          <Link href="/runtime-prefetchable" prefetch={false}>
            Go to runtime-prefetchable page
          </Link>
        </li>
      </ul>

      <h2>Cache value consistency</h2>
      <ul>
        <li data-prefetch="auto">
          <LinkAccordion href="/cache-from-rdc">
            /cache-from-rdc (prefetch="auto")
          </LinkAccordion>
        </li>
        <li data-prefetch="false">
          <Link href="/cache-from-rdc" prefetch={false}>
            /cache-from-rdc (prefetch="false")
          </Link>
        </li>
      </ul>

      <h2>Initial load runtime prefetch</h2>
      <ul>
        <li>
          <Link href="/search-params-only?q=hello" prefetch={false}>
            /search-params-only?q=hello
          </Link>
        </li>
        <li>
          <Link href="/shell-reuse" prefetch={false}>
            /shell-reuse
          </Link>
        </li>
        <li>
          <Link href="/uncached-fetch" prefetch={false}>
            /uncached-fetch
          </Link>
        </li>
      </ul>
    </main>
  )
}
