'use client'

import dynamic from 'next/dynamic'

const Rows = dynamic(() => import('../client-rows'), { ssr: false })

export default function Page() {
  return (
    <main>
      <Rows />
    </main>
  )
}
