import Client from './client'
import Counter from './counter.customts'

export default function Page() {
  return (
    <main>
      <Client />
      <Counter label="count" />
    </main>
  )
}
