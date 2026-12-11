import Link from 'next/link'

import { Counter } from '../counter'

export default function ThirdPage() {
  return (
    <main>
      <p id="third">third</p>
      <Counter label="Third" />
      <Link href="/">Home</Link>
    </main>
  )
}
