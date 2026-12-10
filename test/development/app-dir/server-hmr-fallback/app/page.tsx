import { SHARED } from './shared'
import Client from './client'

export default function Page() {
  return (
    <main>
      <p id="shared-text">{SHARED}</p>
      <Client />
    </main>
  )
}
