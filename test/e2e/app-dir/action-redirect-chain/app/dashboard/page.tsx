import { Suspense } from 'react'
import { ClientUrl } from './client-url'

export default function Page(props: PageProps<'/dashboard'>) {
  return (
    <Suspense fallback={null}>
      <ServerTags {...props} />
      <ClientUrl />
    </Suspense>
  )
}

async function ServerTags({ searchParams }: PageProps<'/dashboard'>) {
  const { tag } = await searchParams
  return <p id="server">{String(tag)}</p>
}
