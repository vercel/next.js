export function getStaticProps() {
  return { props: { title: 'Prerendered Pages Index' } }
}

export default function Page({ title }: { title: string }) {
  return <p id="pages-index">{title}</p>
}
