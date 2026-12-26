import type { Route } from 'next'
import { redirect, permanentRedirect, useRouter } from 'next/navigation'

export type ValidPage = PageProps<'/dashboard'>

export function testRouter(
  router: ReturnType<typeof useRouter>,
  route: Route,
  arbitrary: string
): [void, void, void] {
  const push: void = router.push(route, { scroll: false })
  const replace: void = router.replace(route)
  const prefetch: void = router.prefetch(route, { onInvalidate: () => {} })
  router.push('/dashboard')
  router.replace('/project/123?tab=activity#heading')
  router.prefetch('/gallery/photo/some-slug')
  router.push('/docs/some/thing#heading')
  router.replace('/_shop/')
  router.prefetch('/_shop/sale/boots?q=blue')
  router.prefetch('/_shop/?q=blue#heading')
  router.push<string>(route)

  // @ts-expect-error Unknown static route
  router.push('/dashbord')
  // @ts-expect-error A single dynamic segment cannot contain a slash
  router.push('/project/slug/extra')
  // @ts-expect-error A query does not fill an empty dynamic segment
  router.replace('/project/?q=1')
  // @ts-expect-error Missing the required catch-all segment
  router.replace('/docs/')
  // @ts-expect-error The hash does not fill a missing nested dynamic segment
  router.prefetch('/gallery/photo/#heading')
  // @ts-expect-error Arbitrary strings require an explicit Route assertion
  router.prefetch(arbitrary)

  return [push, replace, prefetch]
}

export function redirectToRoute(route: Route): never {
  return redirect(route, 'push')
}

export function permanentRedirectToRoute(route: Route): never {
  return permanentRedirect(route)
}

export function testRedirectLiterals(
  useStatic: boolean,
  useDynamic: boolean
): never {
  if (useStatic) return redirect('/dashboard#heading')
  if (useDynamic)
    return permanentRedirect('/gallery/photo/123?tab=history', 'replace')
  return redirect('/docs/a/b?query=1#heading')
}

export function testInvalidRedirects(arbitrary: string) {
  // @ts-expect-error Invalid nested dynamic route
  redirect('/gallery/photos/123')
  // @ts-expect-error Unexpected segment after a single dynamic segment
  permanentRedirect('/project/slug/extra')
  // @ts-expect-error Missing the required dynamic segment
  permanentRedirect('/project')
  // @ts-expect-error Arbitrary strings require an explicit Route assertion
  permanentRedirect(arbitrary)
}

export function testRouteFallback(dynamic: `/project/${string}`): never {
  return redirect(dynamic)
}
