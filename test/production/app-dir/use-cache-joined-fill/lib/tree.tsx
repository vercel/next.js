import type { ReactNode } from 'react'

async function Item({ name, children }: { name: string; children: ReactNode }) {
  // Resolve over a few microtasks, so that the cached payload has many rows
  // that complete at different times.
  for (let i = 0; i < 3; i++) await Promise.resolve()
  return <div data-item={name}>{children}</div>
}

/**
 * A tree of async server components. A cached component that renders it
 * produces a Flight payload with many outlined rows.
 */
export function Tree({ prefix, depth }: { prefix: string; depth: number }) {
  if (depth === 0) {
    return <span>{prefix}</span>
  }
  return (
    <>
      {[0, 1, 2].map((i) => (
        <Item key={i} name={`${prefix}-${i}`}>
          <Tree prefix={`${prefix}-${i}`} depth={depth - 1} />
        </Item>
      ))}
    </>
  )
}
