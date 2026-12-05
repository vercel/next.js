import { LinkAccordion } from '../../../../components/link-accordion'

/**
 * Navigation reuse with prefetch inlining: a path param change where the
 * page reads the id, and the head, which is inlined into the page's
 * response, only reads the group. The head reads cookies for every group
 * but the public one, so on its own it would need a runtime prefetch, but
 * the navigation keeps the current head.
 */
export default function Layout({ children }: { children: React.ReactNode }) {
  return (
    <>
      <ul>
        <li>
          <LinkAccordion href="/navigation-reuse/kept-inlined-head/private/a">
            a
          </LinkAccordion>
        </li>
        <li>
          <LinkAccordion
            href="/navigation-reuse/kept-inlined-head/private/b"
            prefetch={true}
          >
            b
          </LinkAccordion>
        </li>
      </ul>
      {children}
    </>
  )
}
