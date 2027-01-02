import { headers } from 'next/headers'
import { connection } from 'next/server'

export const instant = false

export default async function RepeatedFetchesPage() {
  await connection()
  const host = (await headers()).get('host')
  if (!host) {
    throw new Error('Missing request host')
  }

  const origin = `http://${host}`
  const responses = await Promise.all([
    fetch(`${origin}/api/source`, {
      cache: 'no-store',
      signal: new AbortController().signal,
    }).then((response) => response.json()),
    fetch(`${origin}/api/source`, {
      cache: 'no-store',
      signal: new AbortController().signal,
    }).then((response) => response.json()),
    fetch(`${origin}/api/source`, {
      method: 'POST',
      cache: 'no-store',
    }).then((response) => response.json()),
    fetch(`${origin}/api/source?item=1`, {
      cache: 'no-store',
    }).then((response) => response.json()),
    fetch(`${origin}/api/source?item=2`, {
      cache: 'no-store',
    }).then((response) => response.json()),
  ])

  return <p id="repeated-fetches-count">{responses.length}</p>
}
