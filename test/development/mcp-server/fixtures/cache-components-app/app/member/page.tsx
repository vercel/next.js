import { Suspense } from 'react'
import { cookies } from 'next/headers'
import MemberAction from './member-action'

async function Account() {
  return (await cookies()).has('test-member') ? (
    <MemberAction />
  ) : (
    <p>Visitor</p>
  )
}

export default function Page() {
  return (
    <Suspense fallback={<p>Loading account</p>}>
      <Account />
    </Suspense>
  )
}
