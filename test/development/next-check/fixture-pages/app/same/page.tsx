import { Suspense } from 'react'

type Search = Promise<{ next?: string }>

function Form({ next = '' }: { next?: string }) {
  return (
    <form>
      <input type="hidden" name="next" value={next} />
      <button>Sign in</button>
    </form>
  )
}

async function FormWithNext({ searchParams }: { searchParams: Search }) {
  return <Form next={(await searchParams).next} />
}

// The fallback already shows what comes in its place.
export default function Page({ searchParams }: { searchParams: Search }) {
  return (
    <main>
      <h1>Welcome back</h1>
      <Suspense fallback={<Form />}>
        <FormWithNext searchParams={searchParams} />
      </Suspense>
    </main>
  )
}
