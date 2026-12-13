import { Suspense } from 'react'
import { cookies as readCookies } from 'next/headers'

async function Details() {
  return (await readCookies()).size
}

function getDetails() {
  return <Details />
}

function recurse() {
  return recurse()
}

export default function Page() {
  recurse()
  return <Suspense fallback={null}>{getDetails()}</Suspense>
}
