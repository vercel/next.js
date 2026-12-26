import { Html, Head, Main, NextScript } from 'next/document'
import Script from 'next/script'

export default function Document() {
  return (
    <Html>
      <Head nonce="test-nonce" />
      <body>
        <Main />
        <NextScript nonce="test-nonce" />
        <Script
          id="inline-before-interactive"
          strategy="beforeInteractive"
          dangerouslySetInnerHTML={{
            __html: `window.beforeInteractiveRan = true`,
          }}
        />
      </body>
    </Html>
  )
}
