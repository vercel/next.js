import { connection } from 'next/server'
import Grows from '../grows/page'

export const instant = false

// Nothing of this page is prerendered.
export default async function Page() {
  await connection()
  return <Grows />
}
