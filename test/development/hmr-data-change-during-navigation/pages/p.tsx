import { data } from '../lib/p-data'

export function getServerSideProps() {
  return { props: { data } }
}

export default function P({ data }: { data: string }) {
  return <p id="p-data">{data}</p>
}
