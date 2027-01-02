import { LinkAccordion } from '../components/link-accordion'

export default function Page() {
  return (
    <ul>
      <li>
        <LinkAccordion href="/docs/one">/docs/one</LinkAccordion>
      </li>
      <li>
        <LinkAccordion href="/old" prefetch={true}>
          /old
        </LinkAccordion>
      </li>
      <li>
        <LinkAccordion href="/docs/two" prefetch={true}>
          /docs/two
        </LinkAccordion>
      </li>
      <li>
        <LinkAccordion href="/docs/caf%C3%A9,bar" prefetch={true}>
          /docs/café,bar
        </LinkAccordion>
      </li>
    </ul>
  )
}
