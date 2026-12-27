import { connection } from 'next/server'

export const instant = false

export default async function Page() {
  await connection()
  return <p>blocking, and allowed to</p>
}
