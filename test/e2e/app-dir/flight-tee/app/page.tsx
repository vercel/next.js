import { Suspense } from 'react'
import ReactDOM from 'react-dom'
import { connection } from 'next/server'
import { ClientPanel } from './client-panel'
import { echoAction } from './actions'

const LONG_TEXT =
  'flight-tee-é中文😀</script><script>globalThis.__teeInjected=1</script>'.repeat(
    60
  )

async function DynamicSection() {
  await connection()
  ReactDOM.preload('https://example.com/flight-tee-preload.js', {
    as: 'script',
  })

  const deferred = new Promise<string>((resolve) => {
    setTimeout(() => resolve('streamed-via-tee'), 30)
  })

  return (
    <ClientPanel
      nested={{ count: 42, items: ['alpha', 'beta'], optional: undefined }}
      createdAt={new Date('2026-12-18T00:00:00.000Z')}
      entries={
        new Map([
          ['a', 1],
          ['b', 2],
        ])
      }
      tags={new Set(['rsc', 'tee'])}
      bytes={new Uint8Array([0, 42, 128, 255])}
      longText={LONG_TEXT}
      deferred={deferred}
      serverChild={<span>from-server-component</span>}
      onAction={echoAction}
    />
  )
}

export default function Page() {
  return (
    <main>
      <h1 id="title">Flight Tee Home</h1>
      <Suspense fallback={<p id="loading">loading</p>}>
        <DynamicSection />
      </Suspense>
    </main>
  )
}
