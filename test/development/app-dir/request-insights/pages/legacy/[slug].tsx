import type { GetServerSideProps } from 'next'

export const getServerSideProps: GetServerSideProps = async ({ params }) => {
  if (params?.slug === 'error') {
    throw new Error('Request Insights fixture error')
  }
  return params?.slug === 'missing' ? { notFound: true } : { props: {} }
}

export default function LegacyPage() {
  return <p>Rewritten legacy page</p>
}
