import type { AppProps } from 'next/app'
import { appLabel } from '../lib/app-only'

export default function App({ Component, pageProps }: AppProps) {
  return (
    <>
      <header id="app-label">{appLabel}</header>
      <Component {...pageProps} />
    </>
  )
}
