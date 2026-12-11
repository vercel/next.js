import { ExternalHead } from 'external-head'

export default function Page() {
  return (
    <>
      <ExternalHead />
      <p>pages</p>
    </>
  )
}

// Render on every request so the page is rendered by the started server.
export function getServerSideProps() {
  return { props: {} }
}
