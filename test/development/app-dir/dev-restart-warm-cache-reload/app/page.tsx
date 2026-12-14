import Link from 'next/link'

import { Counter } from './counter'

export default function Page() {
  return (
    <main>
      <p id="home">home</p>
      <Counter label="Home" />
      <Link href="/other" id="to-other">
        Other
      </Link>
      <Link href="/third" id="to-third">
        Third
      </Link>
    </main>
  )
}
