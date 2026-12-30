export async function fetchRandomValue(key: string) {
  const url = new URL(`http://localhost:${process.env.PORT}/api/random`)
  url.searchParams.set('key', key)
  const res = await fetch(url, { cache: 'no-store' })

  return res.text()
}
