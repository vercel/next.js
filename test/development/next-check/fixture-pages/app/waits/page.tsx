import { connection } from 'next/server'
import { getNotes } from '../data'

export const instant = false

export default async function Page() {
  await connection()
  const notes = await getNotes()
  return <h1>{notes.join(', ')}</h1>
}
