import Link from 'next/link'
import { LongLoading } from './long-loading'

export default function Loading() {
  return (
    <>
      <LongLoading id="loading-above-segment-fallback" />
      <Link href="/loading-above-segment" id="cancel-to-loading-above-segment">
        Back to loading-above-segment
      </Link>
      <Link href="/loading-above-segment" scroll={false} id="cancel-no-scroll">
        Back without scrolling
      </Link>
    </>
  )
}
