// A literal segment with brackets in it, not a dynamic one.
export function getServerSideProps() {
  return { props: {} }
}

export default function Page() {
  return <p>pages index mixed segment</p>
}
