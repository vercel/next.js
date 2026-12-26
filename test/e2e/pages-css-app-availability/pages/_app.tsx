import type { AppProps } from 'next/app'
// The order matters: `theme.css` must override `header.module.css`, and must be overridden by
// `button.module.css`.
import '../styles/reset.css'
import Header from '../components/header'
import '../styles/theme.css'
import Button from '../components/button'
import '../styles/typography.css'

export default function App({ Component, pageProps }: AppProps) {
  return (
    <>
      <h1 id="title">title</h1>
      <Header id="app-header" />
      <Button id="app-button" />
      <Component {...pageProps} />
    </>
  )
}
