export default function CollidePost({ slug }: { slug: string }) {
  return <p>collide post {slug}</p>
}

export const getStaticProps = ({ params }: { params: { slug: string } }) => ({
  props: { slug: params.slug },
})

// `/collide/prerender-manifest` has its data file at the same path as a
// manifest named `prerender-manifest.json` next to the route's other output.
export const getStaticPaths = () => ({
  paths: [{ params: { slug: 'prerender-manifest' } }],
  fallback: 'blocking',
})
