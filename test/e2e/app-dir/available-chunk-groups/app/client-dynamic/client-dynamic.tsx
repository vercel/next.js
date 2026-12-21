'use client'

import { useEffect, useState } from 'react'
import { layoutShared } from '../../lib/layout-shared'
import { pageShared } from '../../lib/page-shared'

export function ClientDynamic() {
  const [asyncA, setAsyncA] = useState<string[] | null>(null)
  const [asyncB, setAsyncB] = useState<string[] | null>(null)

  useEffect(() => {
    // A dynamic import that loads a second dynamic import: each level must only
    // load the modules its parents didn't load already.
    import('../../lib/async-a').then(async ({ asyncAValues, loadAsyncB }) => {
      setAsyncA(asyncAValues)
      const { asyncBValues } = await loadAsyncB()
      setAsyncB(asyncBValues)
    })
  }, [])

  return (
    <>
      <p id="page-values">{[layoutShared, pageShared].join(',')}</p>
      {asyncA && <p id="async-a-values">{asyncA.join(',')}</p>}
      {asyncB && <p id="async-b-values">{asyncB.join(',')}</p>}
    </>
  )
}
