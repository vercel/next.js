import { Suspense, type ReactNode } from 'react'
import { ClientSearch, Counter } from '../../../components/client'

export default function Layout({
  children,
  modal,
}: {
  children: ReactNode
  modal: ReactNode
}) {
  return (
    <>
      <Counter />
      <Suspense>
        <ClientSearch />
      </Suspense>
      {children}
      {modal}
    </>
  )
}
