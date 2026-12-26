import { connection } from 'next/server'

export type SearchParams = Promise<{ value?: string; rewritten?: string }>

// Renders what the server observed, plus an id that's unique to each render.
export async function ServerData({
  name,
  searchParams,
}: {
  name: string
  searchParams?: SearchParams
}) {
  await connection()
  const search = await searchParams
  return (
    <>
      <p id={`${name}-value`}>{search?.value ?? 'none'}</p>
      <p id={`${name}-rewritten`}>{search?.rewritten ?? 'no'}</p>
      <p id={`${name}-render`}>{crypto.randomUUID()}</p>
    </>
  )
}
