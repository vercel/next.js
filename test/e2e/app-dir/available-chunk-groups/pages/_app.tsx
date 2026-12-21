import type { AppProps } from 'next/app'
import { pagesAppShared } from '../lib/pages/app-shared'

export default function App({ Component, pageProps }: AppProps) {
  return (
    <>
      <p id="app-values">{pagesAppShared}</p>
      <Component {...pageProps} />
    </>
  )
}
