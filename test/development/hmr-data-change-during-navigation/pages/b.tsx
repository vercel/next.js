export function getServerSideProps() {
  return { props: { data: 'b' } }
}

export default function B({ data }: { data: string }) {
  return <p id="b-data">{data}</p>
}
