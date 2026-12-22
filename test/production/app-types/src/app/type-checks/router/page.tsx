'use client'

import { useRouter } from 'next/navigation'
import type { Route } from 'next'

export default function Page() {
  const router = useRouter()

  function test() {
    // Invalid routes:
    router.push('/wrong-link')
    router.push('/blog/a?1/b')
    router.push(`/blog/${'a/b/c'}`)

    // Correctly typed:
    router.push('/dashboard/another')
    router.prefetch('/about')
    router.prefetch('/about', { kind: 'auto' })
    router.prefetch('/about', { kind: 'full' })
    router.prefetch('/about', { kind: 'shell' })
    router.prefetch('/about', { kind: 'prefetch' })
    router.prefetch('/about', { kind: 'navigation' })
    router.prefetch('/about', { onInvalidate() {} })
    router.push('/redirect')
    router.push(`/blog/${'a/b'}`)
    router.push('/invalid' as Route)
    router.back()

    // The router methods don't use `this`, so they can be destructured.
    type ThisIsVoid<T> = unknown extends ThisParameterType<T> ? false : true
    const thisIsVoid: [
      ThisIsVoid<typeof router.push>,
      ThisIsVoid<typeof router.replace>,
      ThisIsVoid<typeof router.prefetch>,
      ThisIsVoid<typeof router.back>,
      ThisIsVoid<typeof router.forward>,
      ThisIsVoid<typeof router.refresh>,
    ] = [true, true, true, true, true, true]
    void thisIsVoid
  }

  return <div onClick={test} />
}
