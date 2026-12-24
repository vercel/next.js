/*

Files in the rsc directory are meant to be packaged as part of the RSC graph using next-app-loader.

*/

import ReactDOM, {
  type PreconnectOptions,
  type PreloadOptions,
} from 'react-dom'

export function preloadStyle(
  href: string,
  crossOrigin: string | undefined,
  nonce: string | undefined
) {
  const opts: PreloadOptions = { as: 'style' }
  if (typeof crossOrigin === 'string') {
    opts.crossOrigin = crossOrigin as PreloadOptions['crossOrigin']
  }
  if (typeof nonce === 'string') {
    opts.nonce = nonce
  }
  ReactDOM.preload(href, opts)
}

export function preloadFont(
  href: string,
  type: string,
  crossOrigin: string | undefined,
  nonce: string | undefined
) {
  const opts: PreloadOptions = { as: 'font', type }
  if (typeof crossOrigin === 'string') {
    opts.crossOrigin = crossOrigin as PreloadOptions['crossOrigin']
  }
  if (typeof nonce === 'string') {
    opts.nonce = nonce
  }
  ReactDOM.preload(href, opts)
}

export function preconnect(
  href: string,
  crossOrigin: string | undefined,
  nonce: string | undefined
) {
  const opts: PreconnectOptions & { nonce?: string } = {}
  if (typeof crossOrigin === 'string') {
    opts.crossOrigin = crossOrigin as PreconnectOptions['crossOrigin']
  }
  if (typeof nonce === 'string') {
    opts.nonce = nonce
  }
  ReactDOM.preconnect(href, opts)
}
