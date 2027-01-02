import Link from 'next/link'
import Form from 'next/form'
import { useRouter, redirect, permanentRedirect } from 'next/navigation'
import type { Route } from 'next'

export function ValidateRoutes() {
  const router = useRouter()

  const validStatic: Route = '/'
  const validDynamic: Route<'/users/123'> = '/users/123'
  // @ts-expect-error unknown route
  const invalidRoute: Route = '/bogus'

  router.push('/')
  router.push('/about')
  router.push('/users/123')
  router.push('/users/123?tab=1')
  router.push('https://example.com')
  // @ts-expect-error unknown route
  router.push('/bogus')
  // @ts-expect-error invalid nested dynamic route
  router.push('/users/a/b')

  router.replace('/')
  router.replace('/users/123')
  // @ts-expect-error unknown route
  router.replace('/bogus')
  // @ts-expect-error invalid nested dynamic route
  router.replace('/users/a/b')

  router.prefetch('/')
  router.prefetch('/users/123')
  // @ts-expect-error unknown route
  router.prefetch('/bogus')
  // @ts-expect-error invalid nested dynamic route
  router.prefetch('/users/a/b')

  redirect('/')
  redirect('/users/123')
  // @ts-expect-error unknown route
  redirect('/bogus')
  // @ts-expect-error invalid nested dynamic route
  redirect('/users/a/b')

  permanentRedirect('/')
  permanentRedirect('/users/123')
  // @ts-expect-error unknown route
  permanentRedirect('/bogus')
  // @ts-expect-error invalid nested dynamic route
  permanentRedirect('/users/a/b')

  return (
    <>
      <Link href="/" />
      <Link href="/users/123" />
      <Link href={{ pathname: '/about' }} />
      {/* @ts-expect-error unknown route */}
      <Link href="/bogus" />
      {/* @ts-expect-error invalid nested dynamic route */}
      <Link href="/users/a/b" />
      <Form action="/" />
      <Form action="/users/123" />
      <Form action={async (_formData: FormData) => {}} />
      {/* @ts-expect-error unknown route */}
      <Form action="/bogus" />
      {/* @ts-expect-error invalid nested dynamic route */}
      <Form action="/users/a/b" />
      {validStatic}
      {validDynamic}
      {invalidRoute}
    </>
  )
}
