import Counter from './counter'
import './styles.css'

export const metadata = { description: 'from-tsx-page' }

// No segment config on purpose: pages under a root layout.go must become
// dynamic through the layout itself (the compiled stub exports
// `dynamic = 'force-dynamic'`), not via a page-level override.
export default function Page() {
  return (
    <main>
      <h1>TS Page</h1>
      <Counter />
    </main>
  )
}
