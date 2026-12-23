import { Suspense, Fragment, lazy } from 'react'
import { BailoutToCSRForNextDynamic } from './dynamic-bailout-to-csr'
import type { ComponentModule } from './types'
import { PreloadChunks } from './preload-chunks'

// Normalize loader to return the module as form { default: Component } for `React.lazy`.
// Also for backward compatible since next/dynamic allows to resolve a component directly with loader
// Client component reference proxy need to be converted to a module.
function convertModule<P>(
  mod: React.ComponentType<P> | ComponentModule<P> | undefined
): {
  default: React.ComponentType<P>
} {
  // Check "default" prop before accessing it, as it could be client reference proxy that could break it reference.
  // Cases:
  // mod: { default: Component }
  // mod: Component
  // mod: { default: proxy(Component) }
  // mod: proxy(Component)
  const hasDefault = mod && 'default' in mod
  return {
    default: hasDefault
      ? (mod as ComponentModule<P>).default
      : (mod as React.ComponentType<P>),
  }
}

const defaultOptions = {
  loader: () => Promise.resolve(convertModule(() => null)),
  loading: null,
  ssr: true,
}

interface LoadableOptions {
  loader?: () => Promise<React.ComponentType<any> | ComponentModule<any>>
  loading?: React.ComponentType<any> | null
  ssr?: boolean
  modules?: string[]
}

function Loadable(options: LoadableOptions) {
  const opts = { ...defaultOptions, ...options }

  // A single load is shared by `preload()` and `React.lazy`, so the loader
  // runs at most once.
  let loadPromise: Promise<{ default: React.ComponentType<any> }> | undefined
  function load() {
    if (!loadPromise) {
      let loaderPromise: ReturnType<typeof opts.loader>
      try {
        loaderPromise = opts.loader()
      } catch (err) {
        // Share a synchronous throw as a rejection, like an async failure.
        loaderPromise = Promise.reject(err)
      }
      loadPromise = loaderPromise.then(convertModule)
    }
    return loadPromise
  }

  const Lazy = lazy(load)
  const Loading = opts.loading

  function LoadableComponent(props: any) {
    const fallbackElement = Loading ? (
      <Loading isLoading={true} pastDelay={true} error={null} />
    ) : null

    // Custom loading always needs a local Suspense boundary.
    // For `ssr: false` without loading, keep a local boundary only during SSR
    // so BailoutToCSRError is caught for prerender; on the client skip the empty
    // boundary so a parent Suspense can own the pending UI (avoids layout flicker).
    const hasSuspenseBoundary =
      !!opts.loading || (!opts.ssr && typeof window === 'undefined')
    const Wrap = hasSuspenseBoundary ? Suspense : Fragment
    const wrapProps = hasSuspenseBoundary ? { fallback: fallbackElement } : {}
    const children = opts.ssr ? (
      <>
        {/* During SSR, we need to preload the CSS from the dynamic component to avoid flash of unstyled content */}
        {typeof window === 'undefined' ? (
          <PreloadChunks moduleIds={opts.modules} />
        ) : null}
        <Lazy {...props} />
      </>
    ) : (
      <BailoutToCSRForNextDynamic>
        <Lazy {...props} />
      </BailoutToCSRForNextDynamic>
    )

    return <Wrap {...wrapProps}>{children}</Wrap>
  }

  LoadableComponent.displayName = 'LoadableComponent'
  LoadableComponent.preload = async (): Promise<void> => {
    // `ssr: false` modules must never be loaded on the server.
    if (!opts.ssr && typeof window === 'undefined') {
      return
    }
    await load()
  }

  return LoadableComponent
}

export default Loadable
