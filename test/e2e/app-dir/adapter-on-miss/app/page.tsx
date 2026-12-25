import Link from 'next/link'
import { LinkAccordion } from './link-accordion'

export default function Page() {
  return (
    <ul>
      {[
        '/static/built-navigation',
        '/incomplete-html-complete-rsc/built-navigation',
        '/ensure-static-navigation/empty-fallback/unbuilt-navigation',
        '/ensure-static-navigation/nonempty-fallback/unbuilt-navigation',
        '/partial-no-fallback/unbuilt-navigation',
        '/blocking/unbuilt-navigation',
        '/empty-html/unbuilt-navigation',
        '/complete-html-dynamic-rsc/unbuilt',
      ].map((path) => (
        <li key={path}>
          <Link href={path} prefetch={false}>
            {path}
          </Link>
        </li>
      ))}
      <li>
        <LinkAccordion href="/static/built-prefetch">
          Prefetch static page
        </LinkAccordion>
      </li>
    </ul>
  )
}
