import { LinkAccordion } from '../components/link-accordion'

export default function NavHubPage() {
  return (
    <main>
      <LinkAccordion href="/static-page" accordionKey="static-prefetch">
        Static Page (prefetched)
      </LinkAccordion>
      <LinkAccordion
        href="/static-page?tab=1"
        prefetch={false}
        accordionKey="static-direct"
      >
        Static Page (direct)
      </LinkAccordion>
    </main>
  )
}
