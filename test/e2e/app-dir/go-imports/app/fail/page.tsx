import { Suspense } from 'react'
import { Explode, Refuse } from '../../greet/greet.go'

async function Fail({
  searchParams,
}: {
  searchParams: Promise<{ call?: string }>
}) {
  const { call } = await searchParams
  if (call === 'panic') {
    return <p>{await Explode('the gopher tripped')}</p>
  }
  return <p>{await Refuse('not today')}</p>
}

export default function Page(props: {
  searchParams: Promise<{ call?: string }>
}) {
  return (
    <Suspense fallback={<p>Loading</p>}>
      <Fail searchParams={props.searchParams} />
    </Suspense>
  )
}
