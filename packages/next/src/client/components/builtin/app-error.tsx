import React from 'react'
import { errorStyles, errorThemeCss } from './error-styles'

// This is the static 500.html page for App Router apps.
// Always a server error, rendered at build time.
function AppError() {
  return (
    <html id="__next_error__">
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <meta name="robots" content="noindex" />
        <meta name="next-error" content="server-error" />
        <title>500: This page couldn&#x2019;t load</title>
        <style dangerouslySetInnerHTML={{ __html: errorThemeCss }} />
      </head>
      <body>
        <main role="alert" data-next-error="" style={errorStyles.container}>
          <h1 style={errorStyles.title}>This page couldn&#x2019;t load</h1>
          <form style={errorStyles.form}>
            <button type="submit" style={errorStyles.button}>
              Reload page
            </button>
          </form>
        </main>
      </body>
    </html>
  )
}

export default AppError
