import { Suspense } from 'react'
import { cookies } from 'next/headers'
import { barrier } from '../../../lib/barrier'
import { Tree } from '../../../lib/tree'

// Header and Footer are shared by every page. The test holds their fills, so
// that a regeneration of one page can join a fill started by another page.
async function Header() {
  'use cache'
  await barrier('shared')
  return (
    <header>
      <Tree prefix="header" depth={3} />
    </header>
  )
}

async function Footer() {
  'use cache'
  await barrier('shared')
  return (
    <footer>
      <Tree prefix="footer" depth={3} />
    </footer>
  )
}

// Each page has its own cache entry, which it always fills itself.
async function Content({ id }: { id: string }) {
  'use cache'
  return <main>Page {id}</main>
}

async function Session() {
  const cookieStore = await cookies()
  return <p>{cookieStore.has('session') ? 'signed in' : 'signed out'}</p>
}

export function generateStaticParams() {
  return [{ id: 'a' }, { id: 'b' }]
}

export default async function Page({
  params,
}: {
  params: Promise<{ id: string }>
}) {
  const { id } = await params
  return (
    <>
      <Header />
      <Suspense fallback={<p>Loading session</p>}>
        <Session />
      </Suspense>
      <Content id={id} />
      <Footer />
    </>
  )
}
