import { lazy, Suspense, useState } from 'react'

const PageModal = lazy(() => import('../components/page-modal'))

export default function Page() {
  const [open, setOpen] = useState(false)

  return (
    <>
      <button id="open-page-modal" onClick={() => setOpen(true)}>
        Open modal from page
      </button>
      {open && (
        <Suspense fallback="Loading page modal">
          <PageModal />
        </Suspense>
      )}
    </>
  )
}
