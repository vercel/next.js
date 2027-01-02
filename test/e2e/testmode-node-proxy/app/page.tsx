export const dynamic = 'force-dynamic'

// Each call passes its own signal, which opts it out of request memoization,
// so both requests must reach the test proxy.
async function get() {
  const res = await fetch('https://example.com/count', {
    signal: new AbortController().signal,
  })
  return res.text()
}

export default async function Page() {
  const first = await get()
  const second = await get()

  return (
    <p id="result">
      first={first} second={second}
    </p>
  )
}
