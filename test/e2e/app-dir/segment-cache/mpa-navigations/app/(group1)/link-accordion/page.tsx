import { LinkAccordion } from '../../../components/link-accordion'

// No other link on this page prefetches /foo, so its route is only learned
// when the accordion is opened.
export default function Page() {
  return (
    <p>
      <LinkAccordion href="/foo">/foo</LinkAccordion>
    </p>
  )
}
