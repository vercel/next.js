import { LinkAccordion } from '../../components/link-accordion'

export default function CatchAllIndex() {
  return (
    <>
      <h1 id="catchall-index">Catch-all index</h1>
      <LinkAccordion href="/catchall/single">Single segment</LinkAccordion>
      <LinkAccordion href="/catchall/double/double">Two segments</LinkAccordion>
    </>
  )
}
