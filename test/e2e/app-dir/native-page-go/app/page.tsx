import { LinkAccordion } from '../components/link-accordion'

export default function Home() {
  return (
    <main>
      <h1>TSX Home</h1>
      <LinkAccordion href="/go" prefetch={false}>
        to go page
      </LinkAccordion>
      <LinkAccordion href="/photo/42" prefetch={false}>
        to photo
      </LinkAccordion>
    </main>
  )
}
