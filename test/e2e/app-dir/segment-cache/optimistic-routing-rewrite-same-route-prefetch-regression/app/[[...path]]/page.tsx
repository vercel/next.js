import { LinkAccordion } from '../../components/link-accordion'

type Params = Promise<{ path?: string[] }>

// One optional catch-all serves every URL, like a CMS-driven site. The proxy
// rewrites /warenkorb to /cart, so both are rendered by this page, with
// different param values.
export default async function Page({ params }: { params: Params }) {
  const { path = [] } = await params
  return (
    <main>
      <p id="path">/{path.join('/')}</p>
      <ul>
        <li>
          <LinkAccordion href="/warenkorb">/warenkorb</LinkAccordion>
        </li>
        <li>
          <LinkAccordion href="/hilfe" prefetch={false}>
            /hilfe
          </LinkAccordion>
        </li>
      </ul>
    </main>
  )
}
