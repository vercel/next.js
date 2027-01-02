import { LinkAccordion } from '../../components/link-accordion'
import { RouterControls } from './router-controls'

export function generateStaticParams() {
  return [{ slide: '2' }, { slide: '3' }]
}

export default async function SlidePage({
  params,
}: {
  params: Promise<{ slide: string }>
}) {
  const { slide } = await params
  return (
    <>
      <p id="slide">Slide {slide}</p>
      {slide === '2' && (
        <>
          <LinkAccordion href="/3" prefetch>
            Next slide
          </LinkAccordion>
          <RouterControls />
        </>
      )}
    </>
  )
}
