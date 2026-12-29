'use turbopack: no side effects'

// This file must be bundled in the app's client layer, it shouldn't be directly
// imported by the server.

export { callServer } from '../../../../client/components/server-action-support'
export { findSourceMapURL } from '../../../../client/app-find-source-map-url'

// A noop wrapper to let the Flight client create the server reference.
// See also: https://github.com/facebook/react/pull/26632
// oxlint-disable-next-line import-js/no-extraneous-dependencies
export { createServerReference } from 'react-server-dom-webpack/client'
