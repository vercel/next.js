import { LinkAccordion } from '../../../../components/link-accordion'

/**
 * Navigation reuse with prefetch inlining: a path param change that only the
 * metadata reads. The head is inlined into the page's response, and the
 * navigation keeps the page, so the only way to prefetch the head is
 * through the page.
 */
export default function Layout({ children }: { children: React.ReactNode }) {
  return (
    <>
      <ul>
        <li>
          <LinkAccordion
            href="/navigation-reuse/inlined-head-param/b"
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
