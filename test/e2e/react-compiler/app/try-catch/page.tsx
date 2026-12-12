'use client'

import { Profiler, useState } from 'react'

// Components that use value blocks (logical and optional-chaining expressions)
// inside try/catch. The Babel React Compiler bails out on these, while the Rust
// port compiles them. Each probe renders a `StaticChild`; when the probe is
// compiled, the child element is memoized and only renders once, even as the
// probe re-renders with new props. The rendered values must stay correct
// either way.

declare global {
  interface Window {
    tryCatchStaticRenders: Record<string, number>
  }
}

if (typeof window !== 'undefined') {
  window.tryCatchStaticRenders = {}
}

function StaticChild({ id }: { id: string }) {
  // Not compiled itself, so the Profiler commits whenever StaticChild is
  // called. Only memoization in the calling probe can skip that.
  'use no memo'
  return (
    <Profiler
      id={id}
      onRender={() => {
        window.tryCatchStaticRenders[id] =
          (window.tryCatchStaticRenders[id] ?? 0) + 1
      }}
    >
      <span />
    </Profiler>
  )
}

function thrower(): never {
  throw new Error('thrown in try')
}

function LogicalAnd({ a, b }: { a: boolean; b: string }) {
  let value
  try {
    value = a && b
  } catch {
    value = 'caught'
  }
  return (
    <div>
      <span data-testid="logical-and">{String(value)}</span>
      <StaticChild id="logical-and" />
    </div>
  )
}

function LogicalOr({ a, b }: { a: string; b: string }) {
  let value
  try {
    value = a || b
  } catch {
    value = 'caught'
  }
  return (
    <div>
      <span data-testid="logical-or">{String(value)}</span>
      <StaticChild id="logical-or" />
    </div>
  )
}

function ThrowInLogical({ shouldThrow }: { shouldThrow: boolean }) {
  let value
  try {
    value = shouldThrow && thrower()
  } catch (error) {
    value = `caught: ${(error as Error).message}`
  }
  return (
    <div>
      <span data-testid="throw-in-logical">{String(value)}</span>
      <StaticChild id="throw-in-logical" />
    </div>
  )
}

type Obj = { x?: { y?: string } } | null

// Kept out of props: React's dev-mode profiling diffs component props and
// would invoke the throwing getter outside the try/catch.
const throwingObj: Obj = {
  get x(): { y?: string } {
    throw new Error('getter threw')
  },
}
const objects: Record<ObjMode, Obj> = {
  ok: { x: { y: 'ok' } },
  throw: throwingObj,
  null: null,
}
type ObjMode = 'ok' | 'throw' | 'null'

function OptionalChain({ mode }: { mode: ObjMode }) {
  const obj = objects[mode]
  let value
  try {
    value = obj?.x?.y
  } catch (error) {
    value = `caught: ${(error as Error).message}`
  }
  return (
    <div>
      <span data-testid="optional-chain">{String(value)}</span>
      <StaticChild id="optional-chain" />
    </div>
  )
}

function NotCompiledControl({ a, b }: { a: boolean; b: string }) {
  'use no memo'
  let value
  try {
    value = a && b
  } catch {
    value = 'caught'
  }
  return (
    <div>
      <span data-testid="not-compiled-control">{String(value)}</span>
      <StaticChild id="not-compiled-control" />
    </div>
  )
}

const steps: Array<{
  and: { a: boolean; b: string }
  or: { a: string; b: string }
  shouldThrow: boolean
  obj: ObjMode
}> = [
  {
    and: { a: true, b: 'first' },
    or: { a: '', b: 'fallback' },
    shouldThrow: false,
    obj: 'ok',
  },
  {
    and: { a: false, b: 'first' },
    or: { a: 'primary', b: 'fallback' },
    shouldThrow: true,
    obj: 'throw',
  },
  {
    and: { a: true, b: 'second' },
    or: { a: '', b: 'other' },
    shouldThrow: false,
    obj: 'null',
  },
]

export default function Page() {
  const [step, setStep] = useState(0)
  const current = steps[step % steps.length]
  return (
    <>
      <div data-testid="step">{step}</div>
      <button onClick={() => setStep((s) => s + 1)}>Next</button>
      <LogicalAnd {...current.and} />
      <NotCompiledControl {...current.and} />
      <LogicalOr {...current.or} />
      <ThrowInLogical shouldThrow={current.shouldThrow} />
      <OptionalChain mode={current.obj} />
    </>
  )
}
