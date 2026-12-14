import { DebugLinkAccordion } from '../../../components/link-accordion'

export default function Page() {
  return (
    <main>
      <ul>
        <li>
          <DebugLinkAccordion href="/in-page/cookies" prefetch />
        </li>
        <li>
          <DebugLinkAccordion href="/in-private-cache/cookies" prefetch />
        </li>
        <li>
          <DebugLinkAccordion href="/passed-to-public-cache/cookies" prefetch />
        </li>
      </ul>
    </main>
  )
}
