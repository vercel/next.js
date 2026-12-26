import vm from 'node:vm'
import { notFound } from 'next/navigation'
import { NextRequest, NextResponse } from 'next/server'

// Non-async route handler returning foreign-realm Promises and custom
// thenables so warm untraced App Route execution exercises non-native promise
// assimilation. Reading `request.nextUrl.searchParams` marks the route dynamic
// under both default and Cache Components builds.
export function GET(request: NextRequest): Promise<Response> {
  const kind = request.nextUrl.searchParams.get('kind')
  if (kind === 'foreign') {
    const response = NextResponse.json(
      { source: 'foreign-promise' },
      { status: 201 }
    )
    return vm.runInNewContext('Promise.resolve(response)', { response })
  }

  if (kind === 'foreign-not-found') {
    let err: unknown
    try {
      notFound()
    } catch (e) {
      err = e
    }
    return vm.runInNewContext('Promise.reject(err)', { err })
  }

  const response = NextResponse.json(
    { source: 'custom-thenable' },
    { status: 202 }
  )
  // Custom thenable whose .then() returns its own non-native thenable (not
  // `instanceof Promise`), mirroring Promise-compatible libraries.
  const makeThenable = <T>(value: T): PromiseLike<T> => ({
    then<TResult1 = T>(
      onfulfilled?: ((v: T) => TResult1 | PromiseLike<TResult1>) | null
    ) {
      const next = onfulfilled
        ? onfulfilled(value)
        : (value as unknown as TResult1)
      return makeThenable(next as TResult1)
    },
  })
  return makeThenable(response) as unknown as Promise<Response>
}
