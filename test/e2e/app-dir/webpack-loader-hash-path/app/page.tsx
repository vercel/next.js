import plain from '../fixtures/value.hash-dir'
import withQuery from '../fixtures/value.hash-dir-query'
import pitched from '../fixtures/d#dir/value.hash-pitch'
import inline from '../fixtures/inline'

export default function Page() {
  return (
    <>
      <p id="plain">{plain}</p>
      <p id="query">{withQuery}</p>
      <p id="pitched">{pitched}</p>
      <p id="inline">{inline}</p>
    </>
  )
}
