import { baz } from '@/baz'

export default function Page() {
  return (
    <>
      <p id="config">{process.env.foo}</p>
      <p id="page">{baz}</p>
    </>
  )
}
