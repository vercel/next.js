import { connection } from 'next/server'
import { RefreshButton } from './refresh-button'

export default async function Page() {
  await connection()
  await new Promise((resolve) => setTimeout(resolve, 1500))

  return (
    <>
      <p id="rendered">Rendered</p>
      <RefreshButton />
    </>
  )
}
