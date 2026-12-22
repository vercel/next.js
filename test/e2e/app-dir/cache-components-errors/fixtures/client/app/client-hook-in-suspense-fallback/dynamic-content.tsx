import { connection } from 'next/server'

export async function DynamicContent() {
  await connection()
  return <p>Dynamic content</p>
}
