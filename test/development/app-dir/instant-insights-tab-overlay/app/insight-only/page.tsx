export default async function Page() {
  const res = await fetch(`http://localhost:${process.env.PORT}/api/data`, {
    cache: 'no-store',
  })
  return <p>Status: {res.status}</p>
}
