import { randomUUID } from 'node:crypto'
import { PHASE_PRODUCTION_BUILD } from 'next/constants'
import type { GetStaticProps } from 'next'

export function getStaticPaths() {
  return { paths: [{ params: { slug: 'built' } }], fallback: 'blocking' }
}

export const getStaticProps: GetStaticProps = ({ params }) => {
  if (params?.slug === 'missing') return { notFound: true }
  return {
    props: {
      generation: randomUUID(),
      phase:
        process.env.NEXT_PHASE === PHASE_PRODUCTION_BUILD ? 'build' : 'runtime',
    },
  }
}

export default function Page({ generation }: { generation: string }) {
  return <p id="generation">{generation}</p>
}
