import { connection } from 'next/server'

export async function requestTimeDelay(ms: number) {
  await connection()
  await new Promise((resolve) => setTimeout(resolve, ms))
}
