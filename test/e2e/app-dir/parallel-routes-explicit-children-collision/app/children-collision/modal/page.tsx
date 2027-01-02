import { LinkAccordion } from '../../../components/link-accordion'

export default function Page() {
  return (
    <>
      <p id="ordinary">ordinary modal host</p>
      <LinkAccordion href="/children-collision/modal/detail" prefetch={false}>
        Open detail
      </LinkAccordion>
    </>
  )
}
