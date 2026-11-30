import { Suspense, Fragment, lazy, useState } from 'react'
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
  // Set once the module has loaded, so instances mounted afterwards can render
  // it directly. `React.lazy` always suspends on its first render, even when
  // the module has already loaded, which would flash the loading fallback.
  let loadedComponent: React.ComponentType<any> | undefined
  function load() {
    if (!loadPromise) {
      let loaderPromise: ReturnType<typeof opts.loader>
      try {
        loaderPromise = opts.loader()
      } catch (err) {
        // Share a synchronous throw as a rejection, like an async failure.
        loaderPromise = Promise.reject(err)
      }
      loadPromise = loaderPromise.then((mod) => {
        const converted = convertModule(mod)
        const component: unknown = converted.default
        // Only render functions and objects (e.g. `forwardRef`, `memo`, client
        // references) directly. Anything else, such as `undefined`, keeps going
        // through `React.lazy`, which reports it as an invalid element type.
        if (
          typeof component === 'function' ||
          (typeof component === 'object' && component !== null)
        ) {
          loadedComponent = converted.default
        }
        return converted
      })
    }
    return loadPromise
  }

  const Lazy = lazy(load)
  const Loading = opts.loading

  function useResolvedComponent(): React.ComponentType<any> {
    if (typeof window === 'undefined') {
      // Hooks are unavailable in Server Components, and a server render
      // happens only once, so no state is needed to keep the type stable.
      return loadedComponent ?? Lazy
    }
    // Pick the component when the instance mounts and keep it, so a mounted
    // instance never switches from `Lazy` to the loaded component, which
    // would remount it and lose its state. The pick is tied to this `Lazy`:
    // Fast Refresh keeps state across a re-created `dynamic()` component, and
    // the new component must use its own loader.
    // eslint-disable-next-line react-hooks/rules-of-hooks -- `typeof window` never changes in a given environment, so the hook order is stable.
    const [pinned, setPinned] = useState(() => ({
      lazy: Lazy,
      component: loadedComponent ?? Lazy,
    }))
    if (pinned.lazy !== Lazy) {
      const repinned = { lazy: Lazy, component: loadedComponent ?? Lazy }
      setPinned(repinned)
      return repinned.component
    }
    return pinned.component
  }

  function LoadableComponent(props: any) {
    const Component = useResolvedComponent()
    const fallbackElement = Loading ? (
      <Loading isLoading={true} pastDelay={true} error={null} />
    ) : null

    // If it's non-SSR or provided a loading component, wrap it in a suspense boundary
    const hasSuspenseBoundary = !opts.ssr || !!opts.loading
    const Wrap = hasSuspenseBoundary ? Suspense : Fragment
    const wrapProps = hasSuspenseBoundary ? { fallback: fallbackElement } : {}
    const children = opts.ssr ? (
      <>
        {/* During SSR, we need to preload the CSS from the dynamic component to avoid flash of unstyled content */}
        {typeof window === 'undefined' ? (
          <PreloadChunks moduleIds={opts.modules} />
        ) : null}
        <Component {...props} />
      </>
    ) : (
      <BailoutToCSRForNextDynamic>
        <Component {...props} />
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
