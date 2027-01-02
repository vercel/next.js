import { LinkAccordion } from '../components/link-accordion'

export default function Page() {
  return (
    <ul>
      <li>
        <LinkAccordion href="/de/sauger">/de/sauger</LinkAccordion>
      </li>
      <li>
        <LinkAccordion href="/de/warenkorb">/de/warenkorb</LinkAccordion>
      </li>
    </ul>
  )
}
