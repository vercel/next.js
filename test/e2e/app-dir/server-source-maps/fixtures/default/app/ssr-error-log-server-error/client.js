'use client'

export function Client({ error }) {
  if (typeof window === 'undefined') {
    // In dev, the Flight client revives the Server Component error with a
    // stack of React's fake functions that replay the server frames. They may
    // be named after a virtual `about://React/...` URL or the server chunk.
    console.log(
      'ssr-error-log-server-error has server frames: ' +
        error.stack.includes('at createServerError')
    )
    console.error(error)
  }
  return null
}
