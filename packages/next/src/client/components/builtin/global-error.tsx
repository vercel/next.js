'use client'

import React from 'react'
import { handleISRError } from '../handle-isr-error'
import { errorStyles, errorThemeCss } from './error-styles'

export type GlobalErrorComponent = React.ComponentType<{
  error: any
  reset: () => void
  retry: () => void
}>

function DefaultGlobalError({ error }: { error: any }) {
  const digest: string | undefined = error?.digest
  const isServerError = !!digest
  const errorType = isServerError ? 'server-error' : 'client-error'
  const title = isServerError
    ? '500: This page couldn\u2019t load'
    : 'Application error: This page couldn\u2019t load'

  handleISRError({ error })

  return (
    <html id="__next_error__">
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <meta name="robots" content="noindex" />
        <meta name="next-error" content={errorType} />
        {digest && <meta name="next-error-digest" content={digest} />}
        <title>{title}</title>
        <style dangerouslySetInnerHTML={{ __html: errorThemeCss }} />
      </head>
      <body>
        <main role="alert" data-next-error="" style={errorStyles.container}>
          <h1 style={errorStyles.title}>This page couldn&#x2019;t load</h1>
          <div style={errorStyles.actions}>
            <form style={errorStyles.form}>
              <button type="submit" style={errorStyles.button}>
                Reload page
              </button>
            </form>
            {!isServerError && (
              <button
                type="button"
                style={errorStyles.buttonSecondary}
                onClick={() => {
                  if (window.history.length > 1) {
                    window.history.back()
                  } else {
                    window.location.href = '/'
                  }
                }}
              >
                Go back
              </button>
            )}
          </div>
          {digest && <p style={errorStyles.digest}>ERROR {digest}</p>}
        </main>
      </body>
    </html>
  )
}

// Exported so that the import signature in the loaders can be identical to user
// supplied custom global error signatures.
export default DefaultGlobalError
