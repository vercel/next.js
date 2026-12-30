'use client'

import { useEffect, useState } from 'react'

async function result(load: Promise<{ value: string }>) {
  try {
    return (await load).value
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

export default function Page() {
  const [values, setValues] = useState<string[]>([])
  useEffect(() => {
    Promise.all([
      result(import('manifest-fallback')),
      result(import('manifest-strict')),
      result(import('manifest-no-fallback')),
    ]).then(setValues)
  }, [])
  return (
    <>
      <p id="fallback">{values[0]}</p>
      <p id="strict">{values[1]}</p>
      <p id="disabled">{values[2]}</p>
    </>
  )
}
