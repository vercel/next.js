import { Suspense } from 'react'
import { connection } from 'next/server'

// Request-time metadata postpones the metadata slot in the prerendered shell.
export async function generateMetadata() {
  await connection()
  return { title: 'html-bot-resume-metadata dynamic title' }
}

async function Dynamic() {
  await connection()
  return <p id="dynamic">dynamic content</p>
}

export default function Page() {
  return (
    <main>
      <h1 id="static">static shell</h1>
      <Suspense fallback={<p id="fallback">loading...</p>}>
        <Dynamic />
      </Suspense>
    </main>
  )
}
