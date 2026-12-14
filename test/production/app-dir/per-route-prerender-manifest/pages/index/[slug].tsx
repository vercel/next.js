export function getStaticPaths() {
  return { paths: [{ params: { slug: 'a' } }], fallback: 'blocking' }
}

export function getStaticProps({ params }: { params: { slug: string } }) {
  return { props: { slug: params.slug } }
}

export default function Page({ slug }: { slug: string }) {
  return <p id="slug">{`pages index ${slug}`}</p>
}
