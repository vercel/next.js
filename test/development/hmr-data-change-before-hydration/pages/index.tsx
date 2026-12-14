import type { GetServerSidePropsContext } from 'next'
import { data } from '../lib/data'

export function getServerSideProps(ctx: GetServerSidePropsContext) {
  const mw = (ctx.req.headers['x-mw'] as string) ?? 'none'
  return { props: { data, mw } }
}

export default function Home({ data, mw }: { data: string; mw: string }) {
  return (
    <main>
      <p id="data">{data}</p>
      <p id="mw">{mw}</p>
    </main>
  )
}
