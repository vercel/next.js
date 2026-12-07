import { LinkAccordion } from '../../../../components/link-accordion'

/**
 * Navigation reuse: a path param that only the metadata reads. The [id]
 * layout and page below are dynamic but ignore the param; generateMetadata
 * reads it. Navigating between ids should fetch the head and keep the layout
 * and page.
 */
export default function Layout({ children }: { children: React.ReactNode }) {
  return (
    <>
      <ul>
        <li>
          <LinkAccordion href="/navigation-reuse/metadata-param/b">
            b
          </LinkAccordion>
        </li>
      </ul>
      {children}
    </>
  )
}
