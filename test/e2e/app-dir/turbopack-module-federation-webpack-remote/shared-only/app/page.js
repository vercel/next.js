'use client'

import { useEffect, useState } from 'react'

export default function Page() {
  const [value, setValue] = useState('loading')
  const [pair, setPair] = useState('loading')
  useEffect(() => {
    import('federation-fixture-local-value').then((shared) => {
      setValue(shared.value)
    })
    Promise.all([import('pair/item'), import('pair_item')]).then(
      ([slash, underscore]) => setPair(`${slash.value}, ${underscore.value}`)
    )
  }, [])
  return (
    <>
      <p id="value">{value}</p>
      <p id="shared-pair">{pair}</p>
    </>
  )
}
