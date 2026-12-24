import { connection } from 'next/server'

export default async function Modal() {
  await connection()
  return <p>Intercepted photo</p>
}
