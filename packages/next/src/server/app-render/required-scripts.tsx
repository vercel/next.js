import { encodeURIPath } from '../../shared/lib/encode-uri-path'
import {
  getTurbopackBootstrapData,
  type BuildManifest,
} from '../get-page-files'
import type { TurbopackBootstrapScript } from '../stream-utils/turbopack-bootstrap-attribute'

import ReactDOM from 'react-dom'
import type { BootstrapScriptDescriptor } from 'react-dom/server'

export function getRequiredScripts(
  buildManifest: BuildManifest,
  assetPrefix: string,
  crossOrigin: undefined | '' | 'anonymous' | 'use-credentials',
  SRIManifest: undefined | Record<string, string>,
  qs: string,
  nonce: string | undefined,
  pagePath: string
): [
  preinitScripts: () => void,
  bootstrapScripts: BootstrapScriptDescriptor[],
  turbopackBootstrap: TurbopackBootstrapScript | undefined,
] {
  const files = (
    buildManifest.rootMainFilesTree?.[pagePath] || buildManifest.rootMainFiles
  ).map(encodeURIPath)
  if (files.length === 0) {
    throw new Error(
      'Invariant: missing bootstrap script. This is a bug in Next.js'
    )
  }

  // Only Turbopack production builds with the shared runtime have bootstrap
  // params. Turbopack then emits the runtime chunk as the last asset of the
  // entry chunk group, so it's the last root main file.
  const turbopackBootstrapData = process.env.__NEXT_DEV_SERVER
    ? undefined
    : getTurbopackBootstrapData(buildManifest, [pagePath])

  const scripts = files.map((file) => ({
    src: `${assetPrefix}/_next/` + file + qs,
    integrity: SRIManifest?.[file],
  }))

  // The bootstrap script is the file that starts the app. React writes it right
  // after the completed shell, and preloads it in the head. With the Turbopack
  // bootstrap data, that's the runtime, and the stream is rewritten to add the
  // data to its tag (see `TurbopackBootstrapScript`).
  const bootstrapScript =
    turbopackBootstrapData !== undefined ? scripts.pop()! : scripts.shift()!
  const bootstrapScripts: BootstrapScriptDescriptor[] = [
    SRIManifest
      ? {
          src: bootstrapScript.src,
          integrity: bootstrapScript.integrity,
          crossOrigin,
        }
      : { src: bootstrapScript.src, crossOrigin },
  ]
  const turbopackBootstrap: TurbopackBootstrapScript | undefined =
    turbopackBootstrapData !== undefined
      ? {
          src: bootstrapScript.src,
          integrity: SRIManifest ? bootstrapScript.integrity : undefined,
          crossOrigin,
          nonce,
          bootstrapData: turbopackBootstrapData,
        }
      : undefined

  const preinitScripts = () => {
    for (let i = 0; i < scripts.length; i++) {
      ReactDOM.preinit(scripts[i].src, {
        as: 'script',
        integrity: scripts[i].integrity,
        nonce,
        crossOrigin,
      })
    }
  }

  return [preinitScripts, bootstrapScripts, turbopackBootstrap]
}
