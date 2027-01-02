import { lazy, Suspense, useState } from 'react'

const AppModal = lazy(() => import('../components/app-modal'))

export default function App({ Component, pageProps }) {
  const [open, setOpen] = useState(false)

  return (
    <>
      <button id="open-app-modal" onClick={() => setOpen(true)}>
        Open modal from _app
      </button>
      {open && (
        <Suspense fallback="Loading app modal">
          <AppModal />
        </Suspense>
      )}
      <Component {...pageProps} />
    </>
  )
}
