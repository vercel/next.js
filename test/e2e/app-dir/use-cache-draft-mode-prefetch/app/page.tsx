import { LinkAccordion } from '../components/link-accordion'

export default function Page() {
  return (
    <>
      <h1>Home</h1>
      <LinkAccordion href="/teams" prefetch={true}>
        Teams
      </LinkAccordion>
    </>
  )
}
