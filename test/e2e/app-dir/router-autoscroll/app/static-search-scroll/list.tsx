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
      <button
        id="static-search-next-hash"
        onClick={() =>
          router.push(
            `/static-search-scroll?page=${page + 1}#static-search-bottom`
          )
        }
        style={{ height: 48, width: '100%' }}
      >
        Next page with hash
      </button>
      <button
        id="static-search-clear"
        onClick={() => router.push('/static-search-scroll')}
        style={{ height: 48, width: '100%' }}
      >
        Clear search params
      </button>
      <button
        id="static-search-same"
        onClick={() => router.push(`/static-search-scroll?page=${page}`)}
        style={{ height: 48, width: '100%' }}
      >
        Same URL push
      </button>
      <button
        id="static-search-redirect"
        onClick={() => router.push('/static-search-redirect')}
        style={{ height: 48, width: '100%' }}
      >
        Redirect to page 2
      </button>
      <div id="static-search-bottom">Bottom</div>
    </main>
  )
}
