import Link from 'next/link'
import type { ReactNode } from 'react'
import {
  Counter,
  RefreshButton,
  ReplaceStateButton,
} from '../../../components/client'

export default function Layout({
  children,
  side,
}: {
  children: ReactNode
  side: ReactNode
}) {
  return (
    <>
      <Counter />
      <RefreshButton />
      <ReplaceStateButton value="changed" />
      <ReplaceStateButton value="unreachable" />
      <Link prefetch={false} href="/native-history-refresh/retained/one">
        One
      </Link>
      <Link prefetch={false} href="/native-history-refresh/retained/two">
        Two
      </Link>
      {children}
      {side}
    </>
  )
}
