'use turbopack: no side effects'

// This file must be bundled in the app's client layer, it shouldn't be directly
// imported by the server.

export { callServer } from '../../../../client/app-call-server'
export { findSourceMapURL } from '../../../../client/app-find-source-map-url'

// A wrapper to let the Flight client create the server reference and eagerly
// preload the lazy server-action-reducer chunk on pages that import a Server
// Action, avoiding an extra network round-trip on the first action invocation.
// See also: https://github.com/facebook/react/pull/26632
// oxlint-disable-next-line import-js/no-extraneous-dependencies
import { createServerReference as createFlightServerReference } from 'react-server-dom-webpack/client'
import { preloadNavigationRuntime } from '../../../../client/components/lazy-navigation-runtime'
import { preloadServerActionReducer } from '../../../../client/components/router-reducer/router-reducer'

export const createServerReference: typeof createFlightServerReference = (
  ...args
) => {
  preloadNavigationRuntime()
  preloadServerActionReducer()
  return createFlightServerReference(...args)
}
