// Turbopack emits this entry as `pages/index/index/[slug].js`, which differs
// from `normalizePagePath`, so the adapter must read it from the manifest.
export default function Page({ slug }: { slug: string }) {
  return <p>index slug {slug}</p>
}

export function getServerSideProps({ params }: { params: { slug: string } }) {
  return { props: { slug: params.slug } }
}
