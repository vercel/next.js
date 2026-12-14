import type React from 'react'
import type { JSX } from 'react'
import Loadable from './lazy-dynamic/loadable'

import type {
  LoadableGeneratedOptions,
  DynamicOptionsLoadingProps,
  Loader,
  LoaderComponent,
} from './lazy-dynamic/types'

export {
  type LoadableGeneratedOptions,
  type DynamicOptionsLoadingProps,
  type Loader,
  type LoaderComponent,
}

export type DynamicOptions<P = {}> = LoadableGeneratedOptions & {
  loading?: () => JSX.Element | null
  loader?: Loader<P>
  loadableGenerated?: LoadableGeneratedOptions
  modules?: string[]
  ssr?: boolean
}

export type LoadableOptions<P = {}> = DynamicOptions<P>

export type LoadableFn<P = {}> = (
  opts: LoadableOptions<P>
) => LoadableComponent<P>

export type LoadableComponent<P = {}> = React.ComponentType<P> & {
  /**
   * Starts loading the component's module, without rendering it. Resolves
   * once the module has loaded, so a later render doesn't need to wait for it.
   * Rejects with the loader's error if loading fails.
   */
  preload(): Promise<void>
}

export default function dynamic<P = {}>(
  dynamicOptions: DynamicOptions<P> | Loader<P>,
  options?: DynamicOptions<P>
): LoadableComponent<P> {
  const loadableOptions: LoadableOptions<P> = {}

  if (typeof dynamicOptions === 'function') {
    loadableOptions.loader = dynamicOptions
  }

  const mergedOptions = {
    ...loadableOptions,
    ...options,
  }

  return Loadable({
    ...mergedOptions,
    modules: mergedOptions.loadableGenerated?.modules,
  })
}
