import { Suspense } from 'react'
import { connection } from 'next/server'

async function getShellId() {
  'use cache'
  return Math.random().toString()
}

async function Dynamic() {
  await connection()
  return <p id="dynamic">dynamic</p>
}

export default async function Page() {
  return (
    <>
      <p id="shell">{await getShellId()}</p>
      <Suspense fallback={<p>loading</p>}>
        <Dynamic />
      </Suspense>
    </>
  )
}
