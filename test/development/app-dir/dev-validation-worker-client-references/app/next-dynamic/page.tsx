import dynamic from 'next/dynamic'

export const instant = true

// The client component is only reachable through `next/dynamic`.
const Client = dynamic(() => import('./client'))

export default function Page() {
  return (
    <main>
      <h1>next/dynamic client import</h1>
      <Client />
    </main>
  )
}
