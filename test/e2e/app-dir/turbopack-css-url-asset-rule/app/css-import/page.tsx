import url from '../../styles/raw.css?marker'
import ClientLink from './client-link'

const newUrl = new URL('../../styles/raw.css?marker', import.meta.url)

export default function Page() {
  return (
    <>
      <a id="server" href={url}>
        server
      </a>
      <ClientLink />
      <span id="new-url" data-url={newUrl.pathname} />
    </>
  )
}
