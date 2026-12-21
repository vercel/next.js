import { Suspense } from 'react'
import { connection } from 'next/server'
import { Counter } from '../../components/counter'

async function Dynamic() {
  await connection()
  return <p id="dynamic">dynamic</p>
}

export default function Page() {
  return (
    <>
      <Suspense fallback={<p>loading</p>}>
        <Dynamic />
      </Suspense>
      <Counter />
    </>
  )
}
