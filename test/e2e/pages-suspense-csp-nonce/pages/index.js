import { Suspense } from 'react'

// More than React's progressive chunk size (12,800 bytes) of HTML before the
// boundary, then a boundary over 500 bytes, so React outlines the boundary
// and reveals it with inline scripts.
const filler = Array.from({ length: 400 }, (_, i) => (
  <p key={i}>filler paragraph {i}</p>
))
const content = Array.from({ length: 40 }, (_, i) => (
  <span key={i}>boundary content {i}</span>
))

export default function Page() {
  return (
    <main>
      {filler}
      <Suspense fallback={<p>loading</p>}>
        <div id="boundary">{content}</div>
      </Suspense>
    </main>
  )
}

export function getServerSideProps() {
  return { props: {} }
}
