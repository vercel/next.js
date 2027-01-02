'use client'

import { useRouter } from 'next/navigation'

export function RouterControls() {
  const router = useRouter()
  return (
    <>
      <button
        id="prefetch-slide"
        onClick={() => router.prefetch('/3', { kind: 'full' })}
      >
        Prefetch next slide
      </button>
      <button id="push-slide" onClick={() => router.push('/3')}>
        Push next slide
      </button>
    </>
  )
}
