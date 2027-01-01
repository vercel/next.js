import { connection } from 'next/server'
import { EmptyBinaryClient } from './client'

export default async function EmptyBinaryPage() {
  await connection()
  return (
    <EmptyBinaryClient
      data={new Uint8Array(0)}
      list={Array.from({ length: 40 }, () => 'x'.repeat(40))}
    />
  )
}
