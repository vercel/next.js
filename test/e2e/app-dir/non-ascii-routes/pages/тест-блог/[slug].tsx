import type { GetServerSideProps } from 'next'

type Props = { slug: string }

export default function Page({ slug }: Props) {
  return <p id="page">pages dynamic {slug}</p>
}

export const getServerSideProps: GetServerSideProps<Props> = async ({
  params,
}) => {
  return { props: { slug: String(params?.slug) } }
}
