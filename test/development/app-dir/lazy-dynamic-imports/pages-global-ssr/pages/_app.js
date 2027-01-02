import App from 'next/app'

export default function MyApp({ Component, pageProps, greeting }) {
  return (
    <>
      <p id="greeting">{greeting}</p>
      <Component {...pageProps} />
    </>
  )
}

MyApp.getInitialProps = async (appContext) => {
  const appProps = await App.getInitialProps(appContext)
  const { getGreeting } = await import('../lib/greeting')
  return { ...appProps, greeting: getGreeting() }
}
