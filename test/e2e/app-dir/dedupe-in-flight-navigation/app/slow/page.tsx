import { connection } from 'next/server'

export default async function SlowPage() {
  await connection()
  await new Promise((resolve) => setTimeout(resolve, 1500))

  return <h1 id="slow-page">Slow Page</h1>
}
