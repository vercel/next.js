import type { GetStaticPaths, GetStaticProps } from 'next'

type Props = { slug: string }

export default function Page({ slug }: Props) {
  return <p id="page">pages prerendered {slug}</p>
}

export const getStaticPaths: GetStaticPaths = async () => {
  return { paths: [{ params: { slug: 'привет' } }], fallback: false }
}

export const getStaticProps: GetStaticProps<Props> = async ({ params }) => {
  return { props: { slug: String(params?.slug) } }
}
