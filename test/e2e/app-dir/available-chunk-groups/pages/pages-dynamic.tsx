import { useEffect, useState } from 'react'
import { pagesAppShared } from '../lib/pages/app-shared'
import { pagesPageShared } from '../lib/pages/page-shared'

export default function Page() {
  const [asyncValues, setAsyncValues] = useState<string[] | null>(null)

  useEffect(() => {
    import('../lib/pages/pages-async').then(({ pagesAsyncValues }) =>
      setAsyncValues(pagesAsyncValues)
    )
  }, [])

  return (
    <>
      <p id="page-values">{[pagesAppShared, pagesPageShared].join(',')}</p>
      {asyncValues && <p id="async-values">{asyncValues.join(',')}</p>}
    </>
  )
}
