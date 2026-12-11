/// <reference types="mdx" />
import Snippet, * as snippetModule from '../mdx/snippet.mdx'

export default function Page() {
  return (
    <>
      <Snippet />
      <p id="snippet-has-markdown">{String('markdown' in snippetModule)}</p>
    </>
  )
}
