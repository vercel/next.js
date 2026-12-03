import plain from '../fixtures/value.hash-dir'
import withQuery from '../fixtures/value.hash-dir-query'

export default function Page() {
  return (
    <>
      <p id="plain">{plain}</p>
      <p id="query">{withQuery}</p>
    </>
  )
}
