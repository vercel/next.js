'use client'

import Link from 'next/link'
import { useSearchParams } from 'next/navigation'
import { useState } from 'react'
import { LinkAccordion } from '../../components/link-accordion'
import { pingAction } from './actions'

export function FailingFetchesLinks() {
  const searchParams = useSearchParams()
  const target = searchParams.get('to') || ''
  const [actionStatus, setActionStatus] = useState('idle')

  const externalHref = target
    ? `/redirect-external?to=${encodeURIComponent(target)}`
    : '/no-content'

  return (
    <div>
      <Link id="cors-link" href={externalHref} prefetch={false}>
        CORS redirect link
      </Link>
      <LinkAccordion href={externalHref}>
        Prefetched CORS redirect link
      </LinkAccordion>
      <Link id="no-content-link" href="/no-content" prefetch={false}>
        204 link
      </Link>
      <Link id="invalid-flight-link" href="/invalid-flight" prefetch={false}>
        Invalid flight link
      </Link>
      <button
        id="blocked-action"
        type="button"
        onClick={async () => {
          try {
            const res = await pingAction()
            setActionStatus(res)
          } catch {
            setActionStatus('error')
          }
        }}
      >
        Run blocked action
      </button>
      <div id="action-status">{actionStatus}</div>
    </div>
  )
}
