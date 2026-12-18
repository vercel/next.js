import { Suspense } from 'react'
import { LinkAccordion } from '../../../components/link-accordion'

type Params = Promise<{ slug?: string[] }>

async function Item({ params }: { params: Params }) {
  const { slug } = await params
  return <p id="full-page">{JSON.stringify(slug ?? null)}</p>
}

export default function OptionalPage({ params }: { params: Params }) {
  return (
    <>
      <LinkAccordion href="/optional">Index</LinkAccordion>
      <LinkAccordion href="/optional/single">Single segment</LinkAccordion>
      <LinkAccordion href="/optional/double/double">Two segments</LinkAccordion>
      <Suspense fallback={<p>Loading page...</p>}>
        <Item params={params} />
      </Suspense>
    </>
  )
}
