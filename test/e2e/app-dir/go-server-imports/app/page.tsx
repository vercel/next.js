import { Greet } from '../compute/compute.go'

export const dynamic = 'force-dynamic'

export default async function Page() {
  const result = await Greet({ name: 'RSC', delay: 0 })
  return <div id="rsc-greeting">{result.greeting}</div>
}
