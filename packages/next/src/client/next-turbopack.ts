// A client-side entry point for Turbopack builds. Includes logic to load chunks,
// but does not include development-time features like hot module reloading.

import './register-deployment-id-global'
import '../lib/require-instrumentation-client'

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
;(
  self as typeof self & { __next_set_public_path__?: () => void }
).__next_set_public_path__ = () => {}
;(self as typeof self & { __webpack_hash__?: string }).__webpack_hash__ = ''

// for the page loader
declare let __turbopack_load__: (chunk: unknown) => Promise<void>

initialize({})
  .then(() => {
    // for the page loader
    ;(
      self as typeof self & {
        __turbopack_load_page_chunks__?: (
          page: string,
          chunksData: unknown[]
        ) => void
      }
    ).__turbopack_load_page_chunks__ = (page, chunksData) => {
      const chunkPromises = chunksData.map((c) => __turbopack_load__(c))

      Promise.all(chunkPromises).catch((err) =>
        console.error('failed to load chunks for page ' + page, err)
      )
    }

    return hydrate()
  })
  .catch((err) => {
    console.error('Error was not caught', err)
  })
