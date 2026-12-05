import { connection } from 'next/server'

type Params = { id: string }

export async function generateMetadata({
  params,
}: {
  params: Promise<Params>
}) {
  const { id } = await params
  return { title: `Param title: ${id}` }
}

export default async function Page() {
  // Dynamic, but never reads params.
  await connection()
  return <p id="page-token">{`Page token: ${Math.random()}`}</p>
}
