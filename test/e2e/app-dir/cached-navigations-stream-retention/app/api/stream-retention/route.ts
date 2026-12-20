import v8 from 'node:v8'
import vm from 'node:vm'
import { type NextRequest, NextResponse } from 'next/server'
import { getRetentionGates } from '../../stream-retention/state'

let cachedGc: (() => void) | undefined

function getGc(): () => void {
  if (!cachedGc) {
    v8.setFlagsFromString('--expose_gc')
    cachedGc = vm.runInNewContext('gc') as () => void
  }
  return cachedGc
}

export async function GET(req: NextRequest) {
  const id = req.nextUrl.searchParams.get('id') ?? 'default'
  const action = req.nextUrl.searchParams.get('action') ?? 'check'
  const gates = getRetentionGates()
  const entry = gates.get(id)

  if (!entry) {
    return NextResponse.json({ found: false })
  }

  if (action === 'gc-check') {
    const gc = getGc()
    for (let i = 0; i < 5; i++) {
      gc()
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    return NextResponse.json({
      found: true,
      supportsDetached: 'detached' in ArrayBuffer.prototype,
      collected: entry.ref.deref() === undefined,
    })
  }

  if (action === 'release') {
    entry.release()
    gates.delete(id)
    return NextResponse.json({ released: true })
  }

  return NextResponse.json({ found: true })
}
