'use client'

import { usePathname, useRouter } from 'next/navigation'
import { redirectAction, refreshAction, revalidateAction } from '../app/actions'
import { LinkAccordion } from './link-accordion'

export function Controls() {
  const router = useRouter()
  const pathname = usePathname()
  const replace = (search: string) => router.replace(`${pathname}?${search}`)

  return (
    // Fixed, so that clicking a button never scrolls the page.
    <div style={{ position: 'fixed', top: 0, right: 0 }}>
      <button id="tab-from" onClick={() => replace('tab=x&from=1')}>
        tab, from
      </button>
      <button id="from-tab" onClick={() => replace('from=1&tab=x')}>
        from, tab
      </button>
      <button id="repeated" onClick={() => replace('a=1&a=2')}>
        repeated
      </button>
      <button id="refresh" onClick={() => refreshAction()}>
        refresh
      </button>
      <button id="revalidate" onClick={() => revalidateAction()}>
        revalidate
      </button>
      <button id="redirect-action" onClick={() => redirectAction()}>
        redirect action
      </button>
      <button
        id="stale-time"
        onClick={() => router.push('/query-order-stale-time?tab=x&from=1')}
      >
        stale time
      </button>
      <button id="other" onClick={() => router.push('/query-order-other')}>
        other
      </button>
      <LinkAccordion href="/query-order-reorder?tab=y&from=1" prefetch={true}>
        full prefetch
      </LinkAccordion>
    </div>
  )
}
