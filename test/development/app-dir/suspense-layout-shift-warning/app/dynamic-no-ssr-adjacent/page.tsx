'use client'

import dynamic from 'next/dynamic'

const Rows = dynamic(() => import('../client-rows'), {
  ssr: false,
  loading: () => <div className="fallback" style={{ height: 600 }} />,
})

export default function Page() {
  return (
    <main>
      <Rows />
      <Rows />
    </main>
  )
}
