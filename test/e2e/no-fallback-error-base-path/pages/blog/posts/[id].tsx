export function getStaticPaths() {
  return { paths: [{ params: { id: 'a' } }], fallback: false }
}

export function getStaticProps() {
  return { props: {} }
}

export default function Post() {
  return <p>post</p>
}
