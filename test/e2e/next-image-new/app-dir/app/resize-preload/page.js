'use client'

import Image from 'next/image'
import { useState } from 'react'

export default function Page() {
  const [sizes, setSizes] = useState('1000px')
  const [src, setSrc] = useState('/wide.png')

  return (
    <>
      <Image src={src} alt="" width={1000} height={500} sizes={sizes} preload />
      <button onClick={() => setSizes('100px')}>Shrink</button>
      <button onClick={() => setSrc('/test.jpg')}>Replace</button>
    </>
  )
}
