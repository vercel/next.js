import Link from 'next/link'
import { PushControls } from './push-controls'

export default function Page() {
  return (
    <main>
      <Link id="slow-link" href="/slow" prefetch={false}>
        Slow Link
      </Link>
      <Link id="other-link" href="/other" prefetch={false}>
        Other Link
      </Link>
      <PushControls />
    </main>
  )
}
