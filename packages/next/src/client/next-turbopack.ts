// A client-side entry point for Turbopack builds. Includes logic to load chunks,
// but does not include development-time features like hot module reloading.

import './register-deployment-id-global'
import '../lib/require-instrumentation-client'

// TODO: Remove use of `any` type.
import { initialize, version, router, emitter, hydrate } from './'

window.next = {
  version,
  turbopack: true,
  // router is initialized later so it has to be live-binded
  get router() {
    return router
  },
  emitter,
}
// TODO(as-any): pre-existing cast, not yet reviewed
// eslint-disable-next-line @next/internal/no-as-any
;(self as any).__next_set_public_path__ = () => {}
// TODO(as-any): pre-existing cast, not yet reviewed
// eslint-disable-next-line @next/internal/no-as-any
;(self as any).__webpack_hash__ = ''

type PageChunkData = string | { path: string }

// For the page loader.
declare let __turbopack_load__: (chunk: PageChunkData) => Promise<void>

// Map of page route -> promise that settles once the page's executable chunks
// finish loading. The route loader consumes these promises in production.
// Creating the map eagerly also lets the route loader detect Turbopack.
const turbopackPageChunkPromises = new Map<string, Promise<unknown>>()
self.__TURBOPACK_PAGE_CHUNK_PROMISES__ = turbopackPageChunkPromises

initialize({})
  .then(() => {
    // for the page loader
    // TODO(as-any): pre-existing cast, not yet reviewed
    // eslint-disable-next-line @next/internal/no-as-any
    ;(self as any).__turbopack_load_page_chunks__ = (
      page: string,
      chunksData: PageChunkData[],
      runtimeChunkPaths?: string[]
    ) => {
      const chunkLoads = chunksData.map((chunkData) => {
        const chunkPath =
          typeof chunkData === 'string' ? chunkData : chunkData.path
        const shouldDelayTimeout =
          !chunkPath.endsWith('.css') && !runtimeChunkPaths?.includes(chunkPath)
        return {
          shouldDelayTimeout,
          promise: __turbopack_load__(chunkData),
        }
      })

      // Preserve loading and error reporting for every chunk. CSS remains
      // subject to the route timeout, and the standalone runtime is already
      // executing. Ordinary JavaScript can still be pending even if another
      // route started loading it, so wait for its promise too.
      Promise.all(chunkLoads.map(({ promise }) => promise)).catch((err) =>
        console.error('failed to load chunks for page ' + page, err)
      )
      const chunksPromise = Promise.all(
        chunkLoads
          .filter(({ shouldDelayTimeout }) => shouldDelayTimeout)
          .map(({ promise }) => promise)
      ).catch(() => {})
      turbopackPageChunkPromises.set(page, chunksPromise)
    }

    return hydrate()
  })
  .catch((err) => {
    console.error('Error was not caught', err)
  })
