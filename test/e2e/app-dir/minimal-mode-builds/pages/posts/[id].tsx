import type { GetStaticPaths, GetStaticProps } from 'next'

export const getStaticPaths: GetStaticPaths = async () => {
  return { paths: [{ params: { id: 'first' } }], fallback: 'blocking' }
}

export const getStaticProps: GetStaticProps<{ id: string }> = async ({
  params,
}) => {
  return { props: { id: String(params?.id) }, revalidate: 60 }
}

export default function Post({ id }: { id: string }) {
  return <p id="post">{id}</p>
}
