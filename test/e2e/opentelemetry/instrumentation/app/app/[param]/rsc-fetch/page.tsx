// We want to trace this fetch in runtime
export const dynamic = 'force-dynamic'

export async function generateMetadata() {
  return {}
}

export default async function Page() {
  const url = process.env.TEST_OTEL_COLLECTOR_PORT
    ? `http://localhost:${process.env.TEST_OTEL_COLLECTOR_PORT}/test-target`
    : 'https://example.vercel.sh'
  const data = await fetch(url)
  return (
    <>
      <p>Page</p>
      <pre>{await data.text()}</pre>
    </>
  )
}
