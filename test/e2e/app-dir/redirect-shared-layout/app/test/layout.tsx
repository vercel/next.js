import { headers } from 'next/headers'
import { redirect } from 'next/navigation'
import { ReactNode } from 'react'

export default async function Layout({ children }: { children: ReactNode }) {
  const path = (await headers()).get('x-current-path') ?? ''
  const [, , first, second] = path.split('/')
  if (!first || !second) {
    redirect('/test/1/1')
  }
  return <div>{children}</div>
}
