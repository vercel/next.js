'use client'

import { useEffect, useState } from 'react'

export default function Page() {
  const [title, setTitle] = useState('')
  useEffect(() => {
    process.nextTick(() => setTitle(process.title))
  }, [])
  return <p id="title">{title}</p>
}
