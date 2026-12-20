import { Suspense } from 'react'
import { connection } from 'next/server'
import { BinaryView } from './binary-view'
import { getRetentionGates } from './state'

type Props = {
  searchParams: Promise<{ id?: string | string[] }>
}

function createTrackedChunk(id: string): Uint8Array {
  // >4096 bytes so React Flight emits the Uint8Array directly to the Node
  // stream without copying into its 4096-byte staging view.
  const buffer = new ArrayBuffer(16384)
  const view = new Uint8Array(buffer)
  view.fill(0x41)

  let release!: () => void
  const promise = new Promise<void>((resolve) => {
    release = resolve
  })
  getRetentionGates().set(id, {
    ref: new WeakRef(buffer),
    release,
    promise,
  })
  return view
}

async function EarlyBinary({ searchParams }: Props) {
  await connection()
  const { id } = await searchParams
  const marker = typeof id === 'string' && id.length > 0 ? id : 'default'
  const bytes = createTrackedChunk(marker)
  return <BinaryView marker={marker} data={bytes} />
}

async function HeldTail({ searchParams }: Props) {
  await connection()
  const { id } = await searchParams
  const marker = typeof id === 'string' && id.length > 0 ? id : 'default'
  const gates = getRetentionGates()
  for (let i = 0; i < 40 && !gates.has(marker); i++) {
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  const entry = gates.get(marker)
  if (entry) {
    await Promise.race([
      entry.promise,
      new Promise<void>((resolve) => setTimeout(resolve, 15000)),
    ])
  }
  return <p id="tail-done">tail:{marker}</p>
}

export default function StreamRetentionPage({ searchParams }: Props) {
  return (
    <main>
      <h1>Stream Retention</h1>
      <Suspense fallback={<p id="early-fallback">Loading binary...</p>}>
        <EarlyBinary searchParams={searchParams} />
      </Suspense>
      <Suspense fallback={<p id="tail-fallback">Holding tail...</p>}>
        <HeldTail searchParams={searchParams} />
      </Suspense>
    </main>
  )
}
