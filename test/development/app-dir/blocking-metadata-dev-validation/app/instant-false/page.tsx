import { connection } from 'next/server'

export const instant = false

export async function generateMetadata() {
  await connection()
  return { title: 'Dynamic metadata' }
}

export default function Page() {
  return <h1>Instant false</h1>
}
