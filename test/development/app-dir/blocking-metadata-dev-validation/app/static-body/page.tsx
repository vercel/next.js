import { connection } from 'next/server'

export async function generateMetadata() {
  await connection()
  return { title: 'Dynamic metadata' }
}

export default function Page() {
  return <h1>Static body</h1>
}
