import plain from '../fixtures/value.hash-dir'
import withQuery from '../fixtures/value.hash-dir-query'
import inHashDir from '../fixtures/d#dir/value.hash-dir'
import inHashDirWithQueryAndFrag from '../fixtures/d#dir/entry'
import esmLoader from '../fixtures/value.esm-loader'

export default function Page() {
  return (
    <>
      <p id="plain">{plain}</p>
      <p id="query">{withQuery}</p>
      <p id="hash-dir">{inHashDir}</p>
      <p id="hash-dir-query">{inHashDirWithQueryAndFrag}</p>
      <p id="esm">{esmLoader}</p>
    </>
  )
}
