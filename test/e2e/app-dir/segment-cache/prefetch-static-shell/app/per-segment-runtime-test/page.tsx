import { LinkAccordion } from '../../components/link-accordion'

export default function Page() {
  return (
    <ul>
      <li>
        <LinkAccordion href="/per-segment-runtime/one">Item one</LinkAccordion>
      </li>
      <li>
        <LinkAccordion href="/per-segment-runtime/one" prefetch={true}>
          Item one (prefetch=true)
        </LinkAccordion>
      </li>
      <li>
        <LinkAccordion href="/per-segment-runtime-ensure-static/one">
          Clamped item one
        </LinkAccordion>
      </li>
      <li>
        <LinkAccordion
          href="/per-segment-runtime-ensure-static/one"
          prefetch={true}
        >
          Clamped item one (prefetch=true)
        </LinkAccordion>
      </li>
      <li>
        <LinkAccordion
          href="/per-segment-runtime-ensure-static/one"
          prefetch="navigation"
        >
          Clamped item one (prefetch=navigation)
        </LinkAccordion>
      </li>
      <li>
        <LinkAccordion href="/per-segment-runtime-metadata/one">
          Metadata item one
        </LinkAccordion>
      </li>
      <li>
        <LinkAccordion href="/per-segment-runtime-metadata/one" prefetch={true}>
          Metadata item one (prefetch=true)
        </LinkAccordion>
      </li>
    </ul>
  )
}
