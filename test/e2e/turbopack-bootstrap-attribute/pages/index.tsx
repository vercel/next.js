import Link from 'next/link'
import { Counter } from '../components/counter'

export default function Page() {
  return (
    <>
      <p id="pages">pages router</p>
      <Counter />
      <Link href="/other" id="to-other">
        other
      </Link>
    </>
  )
}
