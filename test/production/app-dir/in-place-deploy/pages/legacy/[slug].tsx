export function getStaticPaths() {
  return { paths: [], fallback: 'blocking' }
}

export function getStaticProps() {
  return { props: {}, revalidate: 3600 }
}

export default function Page() {
  return <p id="version">{process.env.BUILD_VERSION}</p>
}
