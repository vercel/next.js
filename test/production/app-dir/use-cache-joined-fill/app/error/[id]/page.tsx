import { barrier } from '../../../lib/barrier'
import { Tree } from '../../../lib/tree'

// Shared by every page. The test holds its fill and then makes it fail, after
// a regeneration of another page has joined it.
async function Shared() {
  'use cache'
  if ((await barrier('error-shared')) === 'fail') {
    throw new Error('Shared fill failed')
  }
  return (
    <section>
      <Tree prefix="shared" depth={2} />
    </section>
  )
}

export function generateStaticParams() {
  return [{ id: 'a' }, { id: 'b' }]
}

export default async function Page({
  params,
}: {
  params: Promise<{ id: string }>
}) {
  const { id } = await params
  return (
    <>
      <Shared />
      <p>Page {id}</p>
    </>
  )
}
