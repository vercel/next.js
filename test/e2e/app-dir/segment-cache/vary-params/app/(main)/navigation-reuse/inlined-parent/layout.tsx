import { LinkAccordion } from '../../../../components/link-accordion'

/**
 * Navigation reuse with prefetch inlining: a path param change where the
 * [id] layout reads the param and its page doesn't. The layout is inlined
 * into the page's response, so the only way to prefetch it is through the
 * page, which the navigation keeps.
 */
export default function Layout({ children }: { children: React.ReactNode }) {
  return (
    <>
      <ul>
        <li>
          <LinkAccordion href="/navigation-reuse/inlined-parent/a">
            a
          </LinkAccordion>
        </li>
        <li>
          <LinkAccordion
            href="/navigation-reuse/inlined-parent/b"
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
