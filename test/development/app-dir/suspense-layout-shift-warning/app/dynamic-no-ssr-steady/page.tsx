'use client'

import dynamic from 'next/dynamic'

const Rows = dynamic(() => import('../client-rows'), {
  ssr: false,
  loading: () => <div className="fallback" style={{ height: 200 }} />,
})

export default function Page() {
  return (
    <main>
      <Rows />
    </main>
  )
}
