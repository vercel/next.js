import { connection } from 'next/server'

export default async function Page() {
  await connection()
  await new Promise((resolve) => setTimeout(resolve, 10_000))
  return <p id="loaded">loaded</p>
}
