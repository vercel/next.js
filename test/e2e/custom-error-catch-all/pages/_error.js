export function getServerSideProps() {
  return { props: { message: 'Custom server error fallback' } }
}

export default function ErrorPage({ message }) {
  return <p>{message}</p>
}
