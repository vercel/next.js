import './register-deployment-id-global'
import { initialize, version, router, emitter } from './'
import initHMR from './dev/hot-middleware-client'

import { pageBootstrap } from './page-bootstrap'
//@ts-expect-error requires "moduleResolution": "node16" in tsconfig.json and not .ts extension
import { connect } from '@vercel/turbopack-ecmascript-runtime/browser/dev/hmr-client/hmr-client.ts'
import type { TurbopackMessageSentToBrowser } from '../server/dev/hot-reloader-types'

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

const devClient = initHMR()
initialize({
  devClient,
})
  .then(({ assetPrefix }) => {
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

    connect({
      initialHmrVersion: self.__nextHmrInitialVersion,
      addMessageListener(cb: (message: TurbopackMessageSentToBrowser) => void) {
        devClient.addTurbopackMessageListener(cb)
      },
      sendMessage: devClient.sendTurbopackMessage,
      onUpdateError: devClient.handleUpdateError,
      chunkUpdateListenersGlobal:
        process.env.__NEXT_TURBOPACK_CHUNK_UPDATE_LISTENERS_GLOBAL!,
    })

    return pageBootstrap(assetPrefix)
  })
  .catch((err) => {
    console.error('Error was not caught', err)
  })
