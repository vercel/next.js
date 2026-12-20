'use client'

import { useRouter, useSearchParams } from 'next/navigation'

export function List() {
  const router = useRouter()
  const page = Number(useSearchParams().get('page') ?? '1')

  return (
    <main>
      <h1 id="static-search-title">Page {page}</h1>
      {Array.from({ length: 30 }, (_, i) => (
        <div key={i} style={{ height: 80 }}>
          Item {(page - 1) * 30 + i + 1}
        </div>
      ))}
      <button
        id="static-search-next"
        onClick={() => router.push(`/static-search-scroll?page=${page + 1}`)}
        style={{ height: 48, width: '100%' }}
      >
        Next page
      </button>
      <button
        id="static-search-next-no-scroll"
        onClick={() =>
          router.push(`/static-search-scroll?page=${page + 1}`, {
            scroll: false,
          })
        }
        style={{ height: 48, width: '100%' }}
      >
        Next page without scroll
      </button>
      <div id="static-search-bottom">Bottom</div>
    </main>
  )
}
