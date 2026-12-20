import { randomUUID } from 'node:crypto'
import Link from 'next/link'
import { Suspense } from 'react'
import { connection } from 'next/server'

// Produce >32 Flight chunks during ShellStatic (exceeding Node Transform's
// default objectMode highWaterMark of 16) so inline ShellStatic byte counting
// and draining are exercised past backpressure thresholds.
async function CachedLargeShell() {
  'use cache'
  const blocks = Array.from({ length: 40 }, (_, i) => ({
    id: i,
    // Each string exceeds Flight's 3200-byte outlining threshold so React emits
    // a separate Flight chunk per block during ShellStatic.
    body: `shell-block-${i}-${'s'.repeat(3300)}`,
  }))
  return (
    <div id="large-shell">
      {blocks.map((block) => (
        <section key={block.id} data-shell-block={block.id}>
          {block.body.slice(0, 24)}
          <span hidden>{block.body}</span>
        </section>
      ))}
      <p id="shell-end">shell-complete</p>
    </div>
  )
}

async function DynamicSection() {
  await connection()
  return <p id="dynamic-content">dynamic-ready:{randomUUID()}</p>
}

export default function LargeShellPage() {
  return (
    <main>
      <h1>Large Shell</h1>
      <Link href="/hub" prefetch={false}>
        Go to hub
      </Link>
      <CachedLargeShell />
      <Suspense fallback={<p id="dynamic-fallback">Loading dynamic...</p>}>
        <DynamicSection />
      </Suspense>
    </main>
  )
}
