import { LinkAccordion } from '../components/link-accordion'

export default function Home() {
  return (
    <div id="home">
      <h1>Home</h1>
      <LinkAccordion href="/destination">Destination page</LinkAccordion>
      <LinkAccordion href="/with-client-component">
        Page with a client component
      </LinkAccordion>
    </div>
  )
}
