import { Suspense, type ReactNode } from 'react'
import { connection } from 'next/server'

export async function generateMetadata() {
  await connection()
  return { title: 'Dynamic metadata' }
}

async function Shell({ children }: { children: ReactNode }) {
  await connection()
  return (
    <>
      <header>Dynamic header</header>
      {children}
    </>
  )
}

export default function Layout({ children }: { children: ReactNode }) {
  return (
    <Suspense fallback={<p>Loading...</p>}>
      <Shell>{children}</Shell>
    </Suspense>
  )
}
