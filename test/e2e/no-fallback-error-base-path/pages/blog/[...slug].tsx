import type { GetServerSidePropsContext } from 'next'

export async function getServerSideProps({
  params,
  locale,
}: GetServerSidePropsContext<{ slug: string[] }>) {
  return { props: { text: `${locale} ${params!.slug.join('/')}` } }
}

export default function CatchAll({ text }: { text: string }) {
  return <p id="catch-all">{text}</p>
}
