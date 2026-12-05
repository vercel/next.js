import { LinkAccordion } from '../../components/link-accordion'

export default function Page() {
  return (
    <ul>
      <li>
        <LinkAccordion href="/per-segment-stale-time">
          Segments with different stale times
        </LinkAccordion>
      </li>
      <li>
        <LinkAccordion href="/per-segment-cache-stale-time">
          Segments with caches with different stale times
        </LinkAccordion>
      </li>
    </ul>
  )
}
