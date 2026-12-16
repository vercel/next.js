import type { GetServerSideProps } from 'next'

export const getServerSideProps: GetServerSideProps = async ({ params }) => {
  return params?.slug === 'missing' ? { notFound: true } : { props: {} }
}

export default function LegacyPage() {
  return <p>Rewritten legacy page</p>
}
