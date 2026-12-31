export function getStaticPaths() {
  return { paths: [], fallback: 'blocking' }
}

export function getStaticProps() {
  throw new Error('Failed to generate the requested page')
}

export default function Page() {
  return <p>Catch-all page</p>
}
