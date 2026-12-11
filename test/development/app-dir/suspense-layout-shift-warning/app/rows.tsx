import { connection } from 'next/server'

async function waitForRows() {
  await connection()
  await new Promise((resolve) => setTimeout(resolve, 1500))
}

export async function NoRows() {
  await waitForRows()
  return null
}

/** Reveals its children after a wait, so a boundary inside starts later. */
export async function Later({ children }: { children: React.ReactNode }) {
  await waitForRows()
  return children
}

export async function HiddenField() {
  await waitForRows()
  return <input type="hidden" id="tracking" name="tracking" value="1" />
}

export async function Rows({ count }: { count: number }) {
  await waitForRows()
  return (
    <ul id="rows" style={{ margin: 0, padding: 0, listStyle: 'none' }}>
      {Array.from({ length: count }, (_, i) => (
        <li key={i} style={{ height: 100 }}>
          Row {i + 1}
        </li>
      ))}
    </ul>
  )
}

export function RowsFallback({ count }: { count: number }) {
  return (
    <ul
      className="fallback"
      style={{ margin: 0, padding: 0, listStyle: 'none' }}
    >
      {Array.from({ length: count }, (_, i) => (
        <li key={i} style={{ height: 100 }} />
      ))}
    </ul>
  )
}
