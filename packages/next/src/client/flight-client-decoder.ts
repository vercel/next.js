'use turbopack: no side effects'

// Pure ESM re-export of Flight client decoder APIs so CommonJS modules under
// `dist/client/` and `dist/build/` don't eagerly pull `encodeReply` /
// `createTemporaryReferenceSet` (`client-reply`) into initial client chunks.
// Turbopack's import map (`crates/next-core/src/next_import_map.rs`) remaps
// `react-server-dom-webpack/*` to `react-server-dom-turbopack/*` automatically.
// oxlint-disable-next-line import-js/no-extraneous-dependencies
export {
  createFromFetch,
  createFromReadableStream,
  createServerReference,
} from 'react-server-dom-webpack/client'
