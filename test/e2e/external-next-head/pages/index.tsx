import { ExternalHead } from 'external-head'

export default function Page() {
  return (
    <>
      <ExternalHead />
      <p id="page">pages</p>
    </>
  )
}

// Render on every request so the deployed server renders the page.
export function getServerSideProps() {
  return { props: {} }
}
