export async function getStaticProps() {
  return { props: { value: 'gsp' }, revalidate: 60 }
}

export default function Page({ value }: { value: string }) {
  return <p id="value">{value}</p>
}
