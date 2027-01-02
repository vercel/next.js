'use client'

import type React from 'react'
import { handleISRError } from '../handle-isr-error'
import { errorThemeCss, WarningIcon } from './error-styles'

export type GlobalErrorComponent = React.ComponentType<{
  error: any
  reset: () => void
  retry: () => void
}>

function DefaultGlobalError({ error }: { error: any }) {
  const digest: string | undefined = error?.digest

  handleISRError({ error })

  return (
    <html id="__next_error__">
      <head>
        <style dangerouslySetInnerHTML={{ __html: errorThemeCss }} />
      </head>
      <body>
        <div className="next-error-container">
          <div>
            <WarningIcon />
            <h1>This page couldn&#x2019;t load</h1>
            <p>
              {digest
                ? 'A server error occurred. Reload to try again.'
                : 'Reload to try again, or go back.'}
            </p>
            <div className="next-error-actions">
              <form>
                <button type="submit">Reload</button>
              </form>
              {!digest && (
                <button
                  type="button"
                  className="next-error-secondary"
                  onClick={() => {
                    if (history.length > 1) {
                      history.back()
                    } else {
                      location.href = '/'
                    }
                  }}
                >
                  Back
                </button>
              )}
            </div>
          </div>
        </div>
        {digest && <p className="next-error-digest">ERROR {digest}</p>}
      </body>
    </html>
  )
}

// Exported so that the import signature in the loaders can be identical to user
// supplied custom global error signatures.
export default DefaultGlobalError
