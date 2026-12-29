import type { AppRenderContext } from './app-render'
import { getServerActionSupportModule } from './manifests-singleton'

/**
 * Returns an element that loads the client router's Server Action support, or
 * null if the current route has no server functions.
 *
 * The bundlers include the `ServerActionSupport` client module in a route when
 * a server module of that route registers a server reference (see
 * next-flight-loader/server-reference.ts). So whether the route needs it can be
 * read from the route's client reference manifest.
 *
 * We can't import the client reference here, or in entry-base, because that
 * would add it to every route. We also can't have the registering module hand
 * it over at runtime, because that module may be evaluated lazily, after the
 * segment has started to render.
 */
export function createServerActionSupport(
  ctx: AppRenderContext
): React.ReactNode {
  const supportModule = getServerActionSupportModule()

  if (supportModule === null) {
    return null
  }

  const { createElement, registerClientReference } = ctx.componentMod

  return createElement(
    registerClientReference<React.FunctionComponent>(
      () => null,
      supportModule,
      'ServerActionSupport'
    ),
    { key: 'server-action-support' }
  )
}
