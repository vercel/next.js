import { connection } from 'next/server'

export default async function OtherPage() {
  await connection()
  return <h1 id="other-page">Other Page</h1>
}
